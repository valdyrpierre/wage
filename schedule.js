// schedule.js - the Schedule page: the week view, add / edit / delete shifts, copy the week, and the estimated pay.
// needs shared.js and schedule-core.js loaded first.

window.addEventListener('error', (e) => showPageError(e.message));
window.addEventListener('unhandledrejection', (e) => showPageError(e.reason && e.reason.message ? e.reason.message : String(e.reason)));

function showPageError(message)
{
    console.error('Schedule error:', message);
    let banner = document.getElementById('page-error-banner');
    if (!banner) {
        banner = document.createElement('div');
        banner.id = 'page-error-banner';
        banner.style.cssText = 'background:#fee2e2;color:#991b1b;padding:10px 16px;font-size:0.9rem;border-bottom:1px solid #fca5a5;';
        document.body.insertBefore(banner, document.body.firstChild);
    }
    banner.textContent = 'Schedule error: ' + message + ' (make sure schedule.js, schedule-core.js and shared.js are all uploaded, then press Ctrl+Shift+R)';
}

if (typeof formatMoney === 'undefined' || typeof scheduleUserId === 'undefined') {
    throw new Error('shared.js or schedule-core.js did not load. Check that both are uploaded in the same folder as schedule.html');
}

const SUPABASE_URL = 'https://wuuxogpncyixwxmlhdkz.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_4ProG0sjTH1-DCh9f5QsUg_L85xilyM';
const supabaseClient = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
window.supabaseClient = supabaseClient; // the assistant widget reads the login from this

let currentUser = null;
let userJobs = [];
const taxRate = loadTaxRate(); // the tax % from the dashboard's tax box

// ============================================================
// WEEKLY SCHEDULE — the shifts the user is scheduled to work: week view, copy the week, estimate
// ============================================================
let scheduledShifts = [];     // the scheduled shifts around the week on screen (the month for the estimate too)
let scheduleWeekStart = null; // the Sunday of the week on screen
const MAX_COPY_WEEKS = 12;
let editingShiftId = null;    // the id of the scheduled shift being edited (null = the form adds a new shift)
let toastTimer = null;        // the timer that hides the small message at the bottom of the schedule









// Saves new scheduled shifts (one row, or a whole copied week).
async function addScheduledShifts(rows)
{
    const { error } = await supabaseClient.from('scheduled_shifts').insert(rows);
    return error;
}

// Deletes one scheduled shift.
async function deleteScheduledShift(shiftId)
{
    const { error } = await supabaseClient
        .from('scheduled_shifts')
        .delete()
        .eq('id', shiftId)
        .eq('user_id', currentUser.userId);
    return error;
}

// Changes the times, job, date or break of one scheduled shift.
async function updateScheduledShift(shiftId, changes)
{
    const { error } = await supabaseClient
        .from('scheduled_shifts')
        .update(changes)
        .eq('id', shiftId)
        .eq('user_id', currentUser.userId);
    return error;
}

// Deletes every scheduled shift of the week on screen.
async function deleteScheduledWeek(weekStart)
{
    const { error } = await supabaseClient
        .from('scheduled_shifts')
        .delete()
        .eq('user_id', currentUser.userId)
        .gte('shift_date', dateToStr(weekStart))
        .lt('shift_date', dateToStr(addDays(weekStart, 7)));
    return error;
}




// ---------- ESTIMATE ----------





// The month the estimate is for: the month most of the week on screen is in (its Wednesday).
function getScheduleMonthRange()
{
    const middle = addDays(scheduleWeekStart, 3);
    return {
        start: new Date(middle.getFullYear(), middle.getMonth(), 1),
        end: new Date(middle.getFullYear(), middle.getMonth() + 1, 1)
    };
}

// ---------- SMALL MESSAGES + REMEMBERED TIMES ----------

// Shows a small message at the bottom of the schedule for a few seconds, instead of a pop-up box.
// If an undo function is given, the message also has an Undo button.
function showScheduleToast(message, undoHandler)
{
    const toast = document.getElementById('sched-toast');
    if (!toast) return;

    toast.innerHTML = '';
    toast.appendChild(buildScheduleElement('span', 'sched-toast-text', message));

    if (undoHandler) {
        const undoButton = buildScheduleElement('button', 'sched-toast-undo', 'Undo');
        undoButton.type = 'button';
        undoButton.addEventListener('click', async () => {
            toast.classList.remove('show');
            await undoHandler();
        });
        toast.appendChild(undoButton);
    }

    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('show'), undoHandler ? 8000 : 4000);
}

// Remembers the job and times of the last shift that was added, so the next one starts filled in.
// (the browser storage can be turned off, so nothing here may crash the page)
function rememberScheduleDefaults(form)
{
    try {
        localStorage.setItem('scheduleDefaults', JSON.stringify({ jobId: form.jobId, start: form.start, end: form.end, breakMinutes: form.breakMinutes }));
    } catch (err) {
        console.warn('Could not remember the schedule times:', err);
    }
}

// Fills the Add Shift form with the times of the last shift that was added.
function applyScheduleDefaults()
{
    try {
        const saved = JSON.parse(localStorage.getItem('scheduleDefaults') || 'null');
        if (!saved) return;

        if (saved.start) document.getElementById('sched-start').value = saved.start;
        if (saved.end) document.getElementById('sched-end').value = saved.end;
        document.getElementById('sched-break').value = saved.breakMinutes || 0;
        if (saved.jobId && getScheduleJob(saved.jobId)) document.getElementById('sched-job').value = saved.jobId;
    } catch (err) {
        console.warn('Could not read the remembered schedule times:', err);
    }
}

// ---------- LOAD + DRAW ----------

// Loads the scheduled shifts that the week on screen AND the month estimate need, then draws everything.
async function loadSchedule()
{
    const month = getScheduleMonthRange();
    const weekEnd = addDays(scheduleWeekStart, 7);

    // from the Sunday that starts the month's first week (the earlier shifts of that week count for overtime)
    const fromDate = new Date(Math.min(getWeekStartDate(month.start), scheduleWeekStart));
    const toDate = new Date(Math.max(month.end, weekEnd));

    const shifts = await obtainScheduledShifts(fromDate, toDate);
    if (shifts === null) {
        document.getElementById('sched-week-grid').textContent = 'Could not load the schedule. Run schedule-setup.sql in Supabase one time (SQL Editor), then refresh.';
        return;
    }

    scheduledShifts = shifts;
    renderSchedule();
}


// Builds the box of one scheduled shift: the times, the job, the paid hours and a delete button.
function buildScheduleChip(shift)
{
    const job = getScheduleJob(shift.job_id);
    const chip = buildScheduleElement('div', 'sched-chip', '');

    chip.appendChild(buildScheduleElement('span', 'sched-chip-time', formatClock(shift.start_time) + ' – ' + formatClock(shift.end_time)));
    chip.appendChild(buildScheduleElement('span', 'sched-chip-job', job ? jobLabel(job) : 'Deleted job'));
    chip.appendChild(buildScheduleElement('span', 'sched-chip-hours', getScheduledHours(shift).toFixed(2) + ' hrs'));

    const deleteButton = buildScheduleElement('button', 'sched-chip-delete', '✕');
    deleteButton.type = 'button';
    deleteButton.title = 'Delete this shift';
    deleteButton.addEventListener('click', (e) => {
        e.stopPropagation(); // so the click does not also open the shift for editing
        handleDeleteScheduledShift(shift);
    });
    chip.appendChild(deleteButton);

    // clicking the shift loads it into the form to change it
    chip.title = 'Click to edit this shift';
    chip.addEventListener('click', () => startEditingShift(shift));

    return chip;
}

// Builds one day of the week: the day name, the date, and the shifts of that day.
function buildScheduleDay(date)
{
    const dayShifts = scheduledShifts.filter(shift => shift.shift_date === dateToStr(date));

    const day = buildScheduleElement('div', 'sched-day', '');
    if (dateToStr(date) === todayStr()) day.classList.add('today');

    day.appendChild(buildScheduleElement('span', 'sched-day-name', date.toLocaleDateString(undefined, { weekday: 'short' })));
    day.appendChild(buildScheduleElement('span', 'sched-day-date', date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })));

    if (dayShifts.length === 0) day.appendChild(buildScheduleElement('span', 'sched-day-off', 'Off'));
    dayShifts.forEach(shift => day.appendChild(buildScheduleChip(shift)));

    // the + button opens the form for this day
    const addButton = buildScheduleElement('button', 'sched-day-add', '+ Add');
    addButton.type = 'button';
    addButton.title = 'Add a shift on this day';
    addButton.addEventListener('click', () => startAddingShiftOn(dateToStr(date)));
    day.appendChild(addButton);

    return day;
}

// Draws the seven days of the week on screen.
function renderWeekGrid()
{
    const grid = document.getElementById('sched-week-grid');
    grid.innerHTML = '';

    for (let i = 0; i < 7; i++) {
        grid.appendChild(buildScheduleDay(addDays(scheduleWeekStart, i)));
    }
}

// Writes the label between the arrows: "Oct 18 – Oct 24".
function renderWeekLabel()
{
    const options = { month: 'short', day: 'numeric' };
    const first = scheduleWeekStart.toLocaleDateString(undefined, options);
    const last = addDays(scheduleWeekStart, 6).toLocaleDateString(undefined, options);

    // the hours scheduled in this week are shown next to the dates
    const weekStartStr = dateToStr(scheduleWeekStart);
    const weekEndStr = dateToStr(addDays(scheduleWeekStart, 7));
    const weekHours = scheduledShifts
        .filter(shift => shift.shift_date >= weekStartStr && shift.shift_date < weekEndStr)
        .reduce((sum, shift) => sum + getScheduledHours(shift), 0);

    document.getElementById('sched-week-label').textContent = `${first} – ${last}  •  ${weekHours.toFixed(1)} hrs scheduled`;
}

// Fills the hours and estimated pay of the week on screen and of the month. "After tax" uses
// the same tax % box as the rest of the dashboard.
function renderScheduleSummary()
{
    const payById = calculateSchedulePay(scheduledShifts);
    const keepShare = 1 - taxRate / 100;
    const month = getScheduleMonthRange();

    const week = summarizeSchedule(scheduledShifts, payById, scheduleWeekStart, addDays(scheduleWeekStart, 7));
    const monthTotals = summarizeSchedule(scheduledShifts, payById, month.start, month.end);

    document.getElementById('sched-week-hours').textContent = week.hours.toFixed(2);
    document.getElementById('sched-week-pay').textContent = formatMoney(week.pay);
    document.getElementById('sched-week-net').textContent = formatMoney(week.pay * keepShare);

    document.getElementById('sched-month-label').textContent = month.start.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }) + ' (all scheduled shifts)';
    document.getElementById('sched-month-hours').textContent = monthTotals.hours.toFixed(2);
    document.getElementById('sched-month-pay').textContent = formatMoney(monthTotals.pay);
    document.getElementById('sched-month-net').textContent = formatMoney(monthTotals.pay * keepShare);
}



// Draws the whole schedule section.
function renderSchedule()
{
    renderWeekLabel();
    renderWeekGrid();
    renderScheduleSummary();
}

// Fills the job dropdown of the Add Shift form with all the user's jobs.
function renderScheduleJobOptions()
{
    const select = document.getElementById('sched-job');
    select.innerHTML = '';

    userJobs.forEach(job => {
        const option = document.createElement('option');
        option.value = job.id;
        option.textContent = jobLabel(job);
        option.selected = userJobs[0] && String(job.id) === String(userJobs[0].id);
        select.appendChild(option);
    });
}

// ---------- ADD A SHIFT ----------

// Checks the Add Shift form. Returns the first problem it finds, or an empty string.
function validateScheduleForm(form)
{
    switch (true) {
        case !form.jobId:
            return 'Please choose a job.';
        case !form.date:
            return 'Please choose a date.';
        case !form.start || !form.end:
            return 'Please enter a start and an end time.';
        case form.start === form.end:
            return 'The start and the end time cannot be the same.';
        case isNaN(form.breakMinutes) || form.breakMinutes < 0:
            return 'The unpaid break must be 0 or more minutes.';
        case form.breakMinutes >= getRawShiftMinutes({ start_time: form.start, end_time: form.end }):
            return 'The unpaid break is longer than the shift.';
        default:
            return '';
    }
}

// Puts the form in "add" mode for the given day: today's remembered times, the day filled in, and the
// cursor on the start time.
function startAddingShiftOn(dateStr)
{
    stopEditingShift();
    document.getElementById('sched-date').value = dateStr;
    document.getElementById('sched-add-form').scrollIntoView({ behavior: 'smooth', block: 'center' });
    document.getElementById('sched-start').focus();
}

// Puts the form in "edit" mode: the shift's own job, date and times are loaded, and the button says Save Changes.
function startEditingShift(shift)
{
    editingShiftId = shift.id;

    document.getElementById('sched-job').value = shift.job_id;
    document.getElementById('sched-date').value = shift.shift_date;
    document.getElementById('sched-start').value = shift.start_time.slice(0, 5);
    document.getElementById('sched-end').value = shift.end_time.slice(0, 5);
    document.getElementById('sched-break').value = shift.break_minutes || 0;

    document.getElementById('sched-form-title').textContent = 'Edit shift';
    document.getElementById('sched-submit').value = 'Save Changes';
    document.getElementById('sched-cancel-edit').style.display = 'inline-block';
    document.getElementById('sched-add-form').classList.add('editing');
    document.getElementById('sched-add-form').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

// Puts the form back in "add" mode (used after saving, cancelling, or clicking a + button).
function stopEditingShift()
{
    editingShiftId = null;
    document.getElementById('sched-form-title').textContent = 'Add a shift';
    document.getElementById('sched-submit').value = 'Add Shift';
    document.getElementById('sched-cancel-edit').style.display = 'none';
    document.getElementById('sched-add-form').classList.remove('editing');
    document.getElementById('sched-form-status').textContent = '';
}

addListener('sched-cancel-edit', 'click', () => {
    stopEditingShift();
    applyScheduleDefaults();
});

// First it checks the form, then it saves the shift (a new one, or the changes of the one being edited),
// remembers the times for the next shift, and shows the week of that shift.
addListener('sched-add-form', 'submit', async (e) => {
    e.preventDefault();

    const statusEl = document.getElementById('sched-form-status');
    statusEl.textContent = '';

    const form = {
        jobId: document.getElementById('sched-job').value,
        date: document.getElementById('sched-date').value,
        start: document.getElementById('sched-start').value,
        end: document.getElementById('sched-end').value,
        breakMinutes: parseInt(document.getElementById('sched-break').value || '0', 10)
    };

    const problem = validateScheduleForm(form);
    if (problem) {
        statusEl.textContent = problem;
        return;
    }

    const row = {
        job_id: form.jobId,
        shift_date: form.date,
        start_time: form.start,
        end_time: form.end,
        break_minutes: form.breakMinutes
    };

    const wasEditing = editingShiftId !== null;
    const error = wasEditing
        ? await updateScheduledShift(editingShiftId, row)
        : await addScheduledShifts([{ ...row, user_id: currentUser.userId }]);

    if (error) {
        statusEl.textContent = 'Error saving shift: ' + error.message;
        return;
    }

    rememberScheduleDefaults(form);
    stopEditingShift();
    showScheduleToast(wasEditing ? 'Shift updated.' : 'Shift added.');

    // jump to the week of the saved shift so the user sees it right away
    scheduleWeekStart = getWeekStartDate(parseLocalDate(form.date));
    await loadSchedule();
});

// ---------- DELETE ----------

// Deletes one scheduled shift right away and shows an Undo button for a few seconds
// (undo puts the same shift back), so there is no "are you sure" box to click through.
async function handleDeleteScheduledShift(shift)
{
    const error = await deleteScheduledShift(shift.id);
    if (error) return showScheduleToast('Error deleting shift: ' + error.message);

    if (editingShiftId === shift.id) stopEditingShift();

    showScheduleToast('Shift deleted.', async () => {
        const restoreError = await addScheduledShifts([{
            user_id: currentUser.userId,
            job_id: shift.job_id,
            shift_date: shift.shift_date,
            start_time: shift.start_time,
            end_time: shift.end_time,
            break_minutes: shift.break_minutes
        }]);

        if (restoreError) return showScheduleToast('Could not undo: ' + restoreError.message);
        await loadSchedule();
    });

    await loadSchedule();
}

// Asks first, then deletes every scheduled shift of the week on screen.
addListener('sched-clear-week', 'click', async () => {
    const weekShifts = scheduledShifts.filter(shift => shift.shift_date >= dateToStr(scheduleWeekStart) && shift.shift_date < dateToStr(addDays(scheduleWeekStart, 7)));
    if (weekShifts.length === 0) return showScheduleToast('There are no scheduled shifts in this week.');

    if (!confirm(`Delete all ${weekShifts.length} scheduled shift(s) of this week?`)) return;

    const error = await deleteScheduledWeek(scheduleWeekStart);
    if (error) return showScheduleToast('Error clearing the week: ' + error.message);

    showScheduleToast('Week cleared.');
    await loadSchedule();
});

// ---------- COPY THE WEEK ----------

// The same shift on the same day, job and times (used to not copy a shift twice).
function getShiftKey(jobId, dateStr, startTime, endTime)
{
    return [jobId, dateStr, startTime.slice(0, 5), endTime.slice(0, 5)].join('|');
}

// Builds the rows of the copied weeks: every shift of the week on screen, moved 7, 14, 21... days later.
function buildCopiedRows(weekShifts, weeksCount)
{
    const rows = [];

    for (let week = 1; week <= weeksCount; week++) {
        weekShifts.forEach(shift => {
            rows.push({
                user_id: currentUser.userId,
                job_id: shift.job_id,
                shift_date: dateToStr(addDays(parseLocalDate(shift.shift_date), week * 7)),
                start_time: shift.start_time,
                end_time: shift.end_time,
                break_minutes: shift.break_minutes
            });
        });
    }
    return rows;
}

// First it checks the number of weeks, then it builds the copies and skips the ones that
// already exist, then it saves the rest and shows the next week.
async function copyWeekIntoNextWeeks(weeksCount)
{
    const weekStartStr = dateToStr(scheduleWeekStart);
    const weekEndStr = dateToStr(addDays(scheduleWeekStart, 7));
    const weekShifts = scheduledShifts.filter(shift => shift.shift_date >= weekStartStr && shift.shift_date < weekEndStr);

    switch (true) {
        case isNaN(weeksCount) || weeksCount < 1 || weeksCount > MAX_COPY_WEEKS:
            return showScheduleToast(`Choose between 1 and ${MAX_COPY_WEEKS} weeks.`);
        case weekShifts.length === 0:
            return showScheduleToast('This week has no scheduled shifts to copy. Add the shifts first.');
    }

    const rows = buildCopiedRows(weekShifts, weeksCount);

    // look at what is already scheduled in the weeks we are about to fill
    const existing = await obtainScheduledShifts(addDays(scheduleWeekStart, 7), addDays(scheduleWeekStart, 7 * (weeksCount + 1)));
    if (existing === null) return showScheduleToast('Could not check the next weeks. Try again.');

    const existingKeys = new Set(existing.map(s => getShiftKey(s.job_id, s.shift_date, s.start_time, s.end_time)));
    const newRows = rows.filter(row => !existingKeys.has(getShiftKey(row.job_id, row.shift_date, row.start_time, row.end_time)));

    if (newRows.length === 0) return showScheduleToast('Those weeks already have these shifts.');

    const error = await addScheduledShifts(newRows);
    if (error) return showScheduleToast('Error copying the week: ' + error.message);

    showScheduleToast(`Copied ${newRows.length} shift(s) into the next ${weeksCount} week(s).`);
    scheduleWeekStart = addDays(scheduleWeekStart, 7);
    await loadSchedule();
}

addListener('sched-copy-next', 'click', () => copyWeekIntoNextWeeks(1));

addListener('sched-copy-btn', 'click', () => copyWeekIntoNextWeeks(parseInt(document.getElementById('sched-copy-weeks').value, 10)));

// ---------- WEEK ARROWS ----------

addListener('sched-prev', 'click', async () => {
    scheduleWeekStart = addDays(scheduleWeekStart, -7);
    await loadSchedule();
});

addListener('sched-next', 'click', async () => {
    scheduleWeekStart = addDays(scheduleWeekStart, 7);
    await loadSchedule();
});

addListener('sched-today', 'click', async () => {
    scheduleWeekStart = getWeekStartDate(new Date());
    await loadSchedule();
});

// Starts the schedule: this week on screen, today in the date box, the user's jobs in the dropdown.
async function initSchedule()
{
    scheduleWeekStart = getWeekStartDate(new Date());
    document.getElementById('sched-date').value = todayStr();
    renderScheduleJobOptions();
    applyScheduleDefaults();
    await loadSchedule();
}

// ---------- START ----------
async function init()
{
    const { data: { user }, error } = await supabaseClient.auth.getUser();
    if (error || !user) {
        window.location.href = 'login.html';
        return;
    }
    currentUser = { email: user.email, userId: user.id };
    scheduleUserId = user.id;

    const { data: jobs, error: jobsError } = await supabaseClient
        .from('jobs')
        .select('*')
        .eq('user_id', user.id)
        .order('created_at', { ascending: true });

    if (jobsError) {
        showPageError('Could not load your jobs: ' + jobsError.message);
        return;
    }
    userJobs = jobs || [];

    if (userJobs.length === 0) {
        document.getElementById('sched-week-grid').textContent = 'Add a job on the My Jobs page first, then come back to make your schedule.';
        return;
    }

    await initSchedule();
}

addListener('nav-logout-btn', 'click', async () => {
    await supabaseClient.auth.signOut();
    window.location.href = 'login.html';
});

// ---------- THEME (dark / light) ----------
function applyTheme(isDark)
{
    document.body.classList.toggle('dark', isDark);
    document.getElementById('theme-toggle').textContent = isDark ? '☀️' : '🌙';
}

addListener('theme-toggle', 'click', () => {
    const goDark = !document.body.classList.contains('dark');
    applyTheme(goDark);
    try { localStorage.setItem('theme', goDark ? 'dark' : 'light'); } catch (e) { /* private window, just don't remember it */ }
});

applyTheme(document.body.classList.contains('dark'));

function setNavHeight()
{
    const nav = document.querySelector('.main-nav');
    if (nav) document.documentElement.style.setProperty('--nav-h', nav.offsetHeight + 'px');
}
setNavHeight();
window.addEventListener('resize', setNavHeight);

init().catch(err => {
    console.error('Schedule page failed to load:', err);
    showPageError(err.message);
});
