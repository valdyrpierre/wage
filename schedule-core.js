// schedule-core.js - the small helpers that the dashboard, the Budget page and the Schedule page all use:
// dates, scheduled shifts from the database, and the estimated pay of a schedule (with overtime).
// it needs shared.js loaded first, and each page sets scheduleUserId and userJobs before calling these.

let scheduleUserId = null; // the logged in user's id. every page sets it after it finds out who is logged in

// the tax % the user typed in the box on the dashboard (5 = the Massachusetts rate if nothing was saved)
function loadTaxRate()
{
    try {
        const saved = parseFloat(localStorage.getItem('taxRate'));
        if (!isNaN(saved) && saved >= 0 && saved <= 100) return saved;
    } catch (e) { /* nothing saved */ }
    return 5;
}

// adds a listener only if the element is on the page
function addListener(id, eventName, handler)
{
    const element = document.getElementById(id);
    if (!element) return;
    element.addEventListener(eventName, handler);
}

// the text for a job, like "Sonesta — Front Desk Associate". a job with no company just shows its title
function jobLabel(job)
{
    return job.company ? job.company + ' — ' + job.job_title : job.job_title;
}

// Parses a "YYYY-MM-DD" string (like the value from a date input) as
// LOCAL midnight instead of UTC midnight. Using `new Date("2026-08-20")`
// directly parses it as UTC, which in US timezones actually lands on
// the evening of Aug 19 local time — causing the "day" picker to
// silently roll back one day. This avoids that.
function parseLocalDate(dateStr) {
    const [year, month, day] = dateStr.split('-').map(Number);
    return new Date(year, month - 1, day);
}

function todayStr() {
    // uses the LOCAL date (toISOString would give tomorrow's date after about 8pm Eastern)
    const d = new Date();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${d.getFullYear()}-${month}-${day}`;
}

// Turns a Date into a "YYYY-MM-DD" string using the local date.
function dateToStr(date)
{
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${date.getFullYear()}-${month}-${day}`;
}

// Returns a new Date that is N days after (or before, if N is negative) the given one.
function addDays(date, days)
{
    const result = new Date(date);
    result.setDate(result.getDate() + days);
    return result;
}

// "14:30" or "14:30:00" -> 870 (minutes since midnight)
function timeToMinutes(timeStr)
{
    const [hours, minutes] = timeStr.split(':').map(Number);
    return hours * 60 + minutes;
}

// "14:30:00" -> "2:30 PM"
function formatClock(timeStr)
{
    const [hours, minutes] = timeStr.split(':').map(Number);
    const suffix = hours < 12 ? 'AM' : 'PM';
    return `${hours % 12 || 12}:${String(minutes).padStart(2, '0')} ${suffix}`;
}

// Minutes between the start and the end of a shift. If the end is not after the start,
// the shift goes past midnight, so a day is added. The unpaid break is NOT taken out here.
function getRawShiftMinutes(shift)
{
    const minutes = timeToMinutes(shift.end_time) - timeToMinutes(shift.start_time);
    return minutes > 0 ? minutes : minutes + 24 * 60;
}

// Paid hours of a scheduled shift: the length of the shift minus the unpaid break.
function getScheduledHours(shift)
{
    return Math.max(0, getRawShiftMinutes(shift) - (shift.break_minutes || 0)) / 60;
}

// Finds one of the user's jobs by its id.
function getScheduleJob(jobId)
{
    return userJobs.find(job => String(job.id) === String(jobId));
}

// Gets the scheduled shifts of the user with a shift date from fromDate up to (not including) toDate.
// Returns null if they could not be loaded (for example the table was not created yet).
async function obtainScheduledShifts(fromDate, toDate)
{
    const { data, error } = await supabaseClient
        .from('scheduled_shifts')
        .select('*')
        .eq('user_id', scheduleUserId)
        .gte('shift_date', dateToStr(fromDate))
        .lt('shift_date', dateToStr(toDate))
        .order('shift_date', { ascending: true })
        .order('start_time', { ascending: true });

    if (error) {
        console.error('Could not load the schedule:', error);
        return null;
    }
    return data || [];
}

// Gets the bills that are due in the month (paid or not), so we can compare them with the schedule.
// Returns null if they could not be loaded.
async function obtainMonthBills(monthStart, monthEnd)
{
    const { data, error } = await supabaseClient
        .from('bills')
        .select('amount, due_date')
        .eq('user_id', scheduleUserId)
        .gte('due_date', dateToStr(monthStart))
        .lt('due_date', dateToStr(monthEnd));

    if (error) {
        console.error('Could not load the bills for the schedule:', error);
        return null;
    }
    return data || [];
}

// Adds up the commission logged in the month, before tax. Returns 0 if it could not be loaded.
async function obtainMonthCommission(monthStart, monthEnd)
{
    const { data, error } = await supabaseClient
        .from('commissions')
        .select('amount')
        .eq('user_id', scheduleUserId)
        .gte('entry_date', dateToStr(monthStart))
        .lt('entry_date', dateToStr(monthEnd));

    if (error) {
        console.error('Could not load the commission for the schedule:', error);
        return 0;
    }
    return (data || []).reduce((sum, row) => sum + parseFloat(row.amount), 0);
}

// Dresses a scheduled shift up as a normal shift (clock in, clock out, job wage), so the SAME
// overtime function that calculates the real pay can calculate the estimate.
function buildPayShift(shift)
{
    const job = getScheduleJob(shift.job_id);
    const clockIn = localDateWithTime(shift.shift_date, shift.start_time);
    const clockOut = new Date(clockIn.getTime() + getRawShiftMinutes(shift) * 60000);

    return {
        id: shift.id,
        job_id: shift.job_id,
        clock_in: clockIn.toISOString(),
        clock_out: clockOut.toISOString(),
        jobs: job ? { hourly_wage: job.hourly_wage, company: job.company } : null
    };
}

// "2026-10-23" + "09:30:00" -> a local Date on that day at that time
function localDateWithTime(dateStr, timeStr)
{
    const date = parseLocalDate(dateStr);
    date.setHours(0, timeToMinutes(timeStr), 0, 0);
    return date;
}

// Calculates the estimated pay of every scheduled shift, with the 40 hour overtime rule
// per company per week and the unpaid breaks. Returns a Map: shift id -> pay.
function calculateSchedulePay(shifts)
{
    const payShifts = shifts.map(buildPayShift);

    // the unpaid break of each shift is given to the overtime function as a break that starts at clock in
    const breaksByShiftId = new Map();
    payShifts.forEach((payShift, index) => {
        const breakMs = (shifts[index].break_minutes || 0) * 60000;
        const breakEnd = new Date(new Date(payShift.clock_in).getTime() + breakMs).toISOString();
        breaksByShiftId.set(payShift.id, [{ break_start: payShift.clock_in, break_end: breakEnd }]);
    });

    const payByShift = computeShiftPayWithOvertime(payShifts, breaksByShiftId);

    const payById = new Map();
    payShifts.forEach(payShift => payById.set(payShift.id, payByShift.get(payShift) || 0));
    return payById;
}

// Adds up the hours and the pay of the scheduled shifts dated from fromDate up to toDate.
function summarizeSchedule(shifts, payById, fromDate, toDate)
{
    const from = dateToStr(fromDate);
    const to = dateToStr(toDate);
    const inRange = shifts.filter(shift => shift.shift_date >= from && shift.shift_date < to);

    return {
        hours: inRange.reduce((sum, shift) => sum + getScheduledHours(shift), 0),
        pay: inRange.reduce((sum, shift) => sum + (payById.get(shift.id) || 0), 0)
    };
}

// How many weeks are in the month: the days of the month divided by 7 (31 days = 4.43 weeks).
function getWeeksInMonth(month)
{
    const daysInMonth = Math.round((month.end - month.start) / 86400000);
    return daysInMonth / 7;
}

// Builds one small element with the given tag, class and text.
function buildScheduleElement(tagName, className, text)
{
    const element = document.createElement(tagName);
    element.className = className;
    element.textContent = text;
    return element;
}
