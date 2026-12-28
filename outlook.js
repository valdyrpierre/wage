// outlook.js - the Budget Outlook card on the Budget page: the bills of this month or next month against the
// schedule PLUS the hours the user plans to work. needs shared.js, schedule-core.js and budget.js loaded first.

let userJobs = [];
const taxRate = loadTaxRate(); // the tax % from the dashboard's tax box

// the pay already earned from finished shifts between two dates (overtime and breaks included)
async function computeShiftsPay(startDate, endDate)
{
    const fetchFrom = getWeekStartDate(startDate);

    const { data: shifts, error } = await supabaseClient
        .from('shifts')
        .select('*, jobs(hourly_wage, company)')
        .eq('user_id', scheduleUserId)
        .not('clock_out', 'is', null)
        .gte('clock_in', fetchFrom.toISOString())
        .lt('clock_in', endDate.toISOString());

    if (error || !shifts) {
        console.error('Could not load shifts:', error);
        return 0;
    }

    const breaksByShiftId = await fetchBreaksByShiftId(shifts.map(s => s.id));
    const shiftPayMap = computeShiftPayWithOvertime(shifts, breaksByShiftId);

    let total = 0;
    shifts.forEach(s => {
        const clockIn = new Date(s.clock_in);
        if (clockIn >= startDate && clockIn < endDate) total += shiftPayMap.get(s) || 0;
    });
    return total;
}

// ============================================================
// BUDGET OUTLOOK — the bills of this month or next month against the schedule PLUS the hours the user plans to work
// ============================================================
let outlookMonthOffset = 1;
let outlookData = null;
let outlookPlan = {};
let outlookUsualHours = null;
let outlookLoadToken = 0;
const OUTLOOK_PLAN_KEY = 'outlookPlan';
const OUTLOOK_MAX_HOURS = 100;

function getOutlookMonthRange(offset)
{
    const now = new Date();
    return {
        start: new Date(now.getFullYear(), now.getMonth() + offset, 1),
        end: new Date(now.getFullYear(), now.getMonth() + offset + 1, 1)
    };
}

function loadOutlookPlan()
{
    try {
        const saved = JSON.parse(localStorage.getItem(OUTLOOK_PLAN_KEY));
        outlookPlan = saved && typeof saved === 'object' ? saved : {};
    } catch (e) {
        outlookPlan = {};
    }
}

function saveOutlookPlan()
{
    try { localStorage.setItem(OUTLOOK_PLAN_KEY, JSON.stringify(outlookPlan)); } catch (e) { /* private window, just don't remember it */ }
}

// typed hours first, otherwise the hours the user usually works
function getPlannedHours(jobId)
{
    const typed = outlookPlan[jobId];
    if (typeof typed === 'number' && typed >= 0) return typed;
    return outlookUsualHours ? (outlookUsualHours.get(String(jobId)) || 0) : 0;
}

async function obtainUsualWeeklyHours()
{
    const usual = new Map();
    const since = addDays(new Date(), -28);

    const { data, error } = await supabaseClient
        .from('shifts')
        .select('id, job_id, clock_in, clock_out')
        .eq('user_id', currentUser.userId)
        .not('clock_out', 'is', null)
        .gte('clock_in', since.toISOString());

    if (error || !data) {
        console.error('Could not load the recent shifts for the outlook:', error);
        return usual;
    }

    const breaksByShiftId = await fetchBreaksByShiftId(data.map(shift => shift.id));

    data.forEach(shift => {
        const clockIn = new Date(shift.clock_in).getTime();
        const clockOut = new Date(shift.clock_out).getTime();
        const breakMs = (breaksByShiftId.get(shift.id) || []).reduce((sum, b) => {
            const start = Math.max(new Date(b.break_start).getTime(), clockIn);
            const end = Math.min(b.break_end ? new Date(b.break_end).getTime() : clockOut, clockOut);
            return sum + Math.max(0, end - start);
        }, 0);
        const hours = Math.max(0, clockOut - clockIn - breakMs) / 3600000;
        usual.set(String(shift.job_id), (usual.get(String(shift.job_id)) || 0) + hours);
    });

    usual.forEach((hours, jobId) => usual.set(jobId, Math.round(hours / 4 * 2) / 2));
    return usual;
}

async function refreshOutlook()
{
    if (!document.getElementById('outlook-gap-box')) return;

    const token = ++outlookLoadToken;
    const month = getOutlookMonthRange(outlookMonthOffset);

    try {
        const todayStart = parseLocalDate(todayStr());
        const [shifts, bills, commission, earned, usual] = await Promise.all([
            obtainScheduledShifts(getWeekStartDate(month.start), month.end),
            obtainMonthBills(month.start, month.end),
            outlookMonthOffset === 0 ? obtainMonthCommission(month.start, month.end) : Promise.resolve(0),
            outlookMonthOffset === 0 ? computeShiftsPay(month.start, todayStart) : Promise.resolve(0),
            outlookUsualHours ? Promise.resolve(outlookUsualHours) : obtainUsualWeeklyHours()
        ]);

        if (token !== outlookLoadToken) return;

        outlookUsualHours = usual;
        outlookData = { month, shifts: shifts || [], bills, commission, earned, shiftsLoaded: shifts !== null };
        buildOutlookPlanRows();
        renderOutlookResults();
    } catch (err) {
        console.error('Could not build the budget outlook:', err);
        document.getElementById('outlook-gap-detail').textContent = 'Could not load the outlook. Press F12 to see why.';
    }
}

// planned hours fill weeks with nothing scheduled for that job, skipping weeks already over
function calculatePlannedPay(data)
{
    const todayText = todayStr();
    let hours = 0;
    let pay = 0;
    let weeksUsed = 0;

    for (let weekStart = getWeekStartDate(data.month.start); weekStart < data.month.end; weekStart = addDays(weekStart, 7)) {
        const weekStartText = dateToStr(weekStart);
        const weekEndText = dateToStr(addDays(weekStart, 7));
        if (weekEndText <= todayText) continue;

        let daysInMonth = 0;
        for (let i = 0; i < 7; i++) {
            const day = addDays(weekStart, i);
            if (day >= data.month.start && day < data.month.end) daysInMonth++;
        }
        const share = daysInMonth / 7;

        let weekUsed = false;
        userJobs.forEach(job => {
            const weeklyHours = getPlannedHours(job.id);
            const wage = parseFloat(job.hourly_wage);
            if (!(weeklyHours > 0) || !(wage > 0)) return;

            const alreadyScheduled = data.shifts.some(shift =>
                String(shift.job_id) === String(job.id) && shift.shift_date >= weekStartText && shift.shift_date < weekEndText);
            if (alreadyScheduled) return;

            const weekPay = wage * Math.min(weeklyHours, 40) + wage * 1.5 * Math.max(0, weeklyHours - 40);
            hours += weeklyHours * share;
            pay += weekPay * share;
            weekUsed = true;
        });
        if (weekUsed) weeksUsed++;
    }

    return { hours, pay, weeksUsed };
}

function buildOutlookPlanRows()
{
    const holder = document.getElementById('outlook-plan');
    holder.replaceChildren();

    if (userJobs.length === 0) {
        holder.appendChild(buildScheduleElement('p', 'hint', 'Add a job in My Jobs first.'));
        return;
    }

    userJobs.forEach(job => {
        const row = buildScheduleElement('div', 'outlook-plan-row', '');

        const name = buildScheduleElement('div', 'outlook-plan-name', '');
        name.appendChild(buildScheduleElement('span', 'outlook-plan-job', jobLabel(job)));
        const usual = outlookUsualHours ? (outlookUsualHours.get(String(job.id)) || 0) : 0;
        name.appendChild(buildScheduleElement('span', 'outlook-plan-sub', formatMoney(parseFloat(job.hourly_wage) || 0) + '/hr  •  you usually work ' + usual + ' hrs a week'));
        row.appendChild(name);

        const input = document.createElement('input');
        input.type = 'number';
        input.id = 'outlook-hours-' + job.id;
        input.name = 'outlook-hours-' + job.id;
        input.min = '0';
        input.max = String(OUTLOOK_MAX_HOURS);
        input.step = '0.5';
        input.value = String(getPlannedHours(job.id));
        input.setAttribute('aria-label', 'Planned hours per week for ' + jobLabel(job));

        const setHours = (value) => {
            let hours = parseFloat(value);
            if (isNaN(hours) || hours < 0) hours = 0;
            if (hours > OUTLOOK_MAX_HOURS) hours = OUTLOOK_MAX_HOURS;
            outlookPlan[job.id] = hours;
            saveOutlookPlan();
            renderOutlookResults();
        };

        input.addEventListener('input', () => setHours(input.value));

        const makeStepButton = (text, change, label) => {
            const button = buildScheduleElement('button', 'outlook-step', text);
            button.type = 'button';
            button.setAttribute('aria-label', label + ' for ' + jobLabel(job));
            button.addEventListener('click', () => {
                const next = Math.max(0, Math.min(OUTLOOK_MAX_HOURS, (parseFloat(input.value) || 0) + change));
                input.value = String(next);
                setHours(next);
            });
            return button;
        };

        const controls = buildScheduleElement('div', 'outlook-plan-controls', '');
        controls.appendChild(makeStepButton('−', -1, 'One hour less'));
        controls.appendChild(input);
        controls.appendChild(buildScheduleElement('span', 'outlook-plan-unit', 'hrs / week'));
        controls.appendChild(makeStepButton('+', 1, 'One hour more'));
        row.appendChild(controls);

        holder.appendChild(row);
    });
}

function renderOutlookResults()
{
    if (!outlookData) return;

    const { month, shifts, bills, commission, earned } = outlookData;
    const isThisMonth = outlookMonthOffset === 0;
    const monthName = month.start.toLocaleDateString(undefined, { month: 'long' });
    const box = document.getElementById('outlook-gap-box');
    const detail = document.getElementById('outlook-gap-detail');
    const advice = document.getElementById('outlook-advice');
    const keepShare = 1 - taxRate / 100;

    document.getElementById('outlook-month-label').textContent = month.start.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    advice.textContent = '';

    if (bills === null || !outlookData.shiftsLoaded) {
        box.className = 'summary-box sched-gap-box';
        document.getElementById('outlook-gap-title').textContent = 'Not loaded';
        document.getElementById('outlook-gap-amount').textContent = '—';
        ['outlook-bills', 'outlook-scheduled', 'outlook-planned', 'outlook-takehome'].forEach(id => { document.getElementById(id).textContent = '—'; });
        detail.textContent = 'Could not load your bills or schedule. Press F12 to see why.';
        return;
    }

    const payById = calculateSchedulePay(shifts);
    const scheduledFrom = isThisMonth ? new Date(Math.max(month.start, parseLocalDate(todayStr()))) : month.start;
    const scheduled = summarizeSchedule(shifts, payById, scheduledFrom, month.end);
    const planned = calculatePlannedPay(outlookData);
    const billsTotal = bills.reduce((sum, bill) => sum + parseFloat(bill.amount), 0);
    const weeksInMonth = getWeeksInMonth(month);

    const scheduledNet = scheduled.pay * keepShare;
    const plannedNet = planned.pay * keepShare;
    const commissionNet = commission * keepShare;
    const earnedNet = earned * keepShare;
    const takeHome = earnedNet + scheduledNet + plannedNet + commissionNet;
    const leftOver = takeHome - billsTotal;

    document.getElementById('outlook-earned-box').hidden = !isThisMonth;
    document.getElementById('outlook-earned').textContent = formatMoney(earnedNet);
    document.getElementById('outlook-bills').textContent = formatMoney(billsTotal);
    document.getElementById('outlook-bills-sub').textContent = bills.length + (bills.length === 1 ? ' bill' : ' bills');
    document.getElementById('outlook-scheduled').textContent = formatMoney(scheduledNet);
    document.getElementById('outlook-scheduled-sub').textContent = scheduled.hours.toFixed(1) + (isThisMonth ? ' hrs still scheduled' : ' hrs scheduled');
    document.getElementById('outlook-planned').textContent = formatMoney(plannedNet);
    document.getElementById('outlook-planned-sub').textContent = planned.hours.toFixed(1) + ' planned hrs in ' + planned.weeksUsed + (planned.weeksUsed === 1 ? ' week' : ' weeks');
    document.getElementById('outlook-takehome').textContent = formatMoney(takeHome);
    document.getElementById('outlook-takehome-sub').textContent = commission > 0 ? 'after tax, with commission' : 'after tax';

    const sources = `${isThisMonth ? 'You have already earned ' + formatMoney(earnedNet) + ', your scheduled shifts still to come bring in ' : 'Your scheduled shifts bring in '}${formatMoney(scheduledNet)}, your planned hours ${formatMoney(plannedNet)}${commission > 0 ? ' and your commission ' + formatMoney(commissionNet) : ''}, after the ${taxRate}% tax.`;

    if (bills.length === 0) {
        box.className = 'summary-box sched-gap-box';
        document.getElementById('outlook-gap-title').textContent = 'No bills added yet';
        document.getElementById('outlook-gap-amount').textContent = formatMoney(takeHome);
        detail.textContent = `There are no bills saved for ${monthName} yet, so this is the expected take-home only. Add them on the Budget page to see what is left over. ${sources}`;
        return;
    }

    const adviceJob = userJobs.slice().sort((a, b) => parseFloat(b.hourly_wage) - parseFloat(a.hourly_wage))[0];
    const adviceWage = adviceJob ? parseFloat(adviceJob.hourly_wage) * keepShare : 0;
    const monthHoursPerWeek = (scheduled.hours + planned.hours) / weeksInMonth;
    const weeksLeft = isThisMonth ? Math.max(1 / 7, (month.end - new Date(Math.max(month.start, parseLocalDate(todayStr())))) / 604800000) : weeksInMonth;

    if (leftOver >= 0) {
        box.className = 'summary-box sched-gap-box gap-ok';
        document.getElementById('outlook-gap-title').textContent = 'Left over in ' + monthName;
        document.getElementById('outlook-gap-amount').textContent = formatMoney(leftOver);
        detail.textContent = `Your ${formatMoney(billsTotal)} of bills are covered with ${formatMoney(leftOver)} to spare${weeksLeft >= 1 ? ' (' + formatMoney(leftOver / weeksLeft) + ' a week)' : ''}. ${sources}`;

        if (adviceWage > 0 && leftOver > 0 && monthHoursPerWeek > 0 && weeksLeft >= 1) {
            const spareHours = Math.floor(Math.min(monthHoursPerWeek, leftOver / weeksLeft / adviceWage) * 2) / 2;
            if (spareHours >= 0.5) advice.textContent = `You could work about ${spareHours} fewer hours a week at ${jobLabel(adviceJob)} and still cover all your bills.`;
        }
        return;
    }

    const shortBy = -leftOver;
    box.className = 'summary-box sched-gap-box gap-short';
    document.getElementById('outlook-gap-title').textContent = 'Short in ' + monthName;
    document.getElementById('outlook-gap-amount').textContent = formatMoney(shortBy);
    detail.textContent = `Your ${formatMoney(billsTotal)} of bills are ${formatMoney(shortBy)} more than the ${formatMoney(takeHome)} you would take home ${weeksLeft >= 1 ? '(' + formatMoney(shortBy / weeksLeft) + ' a week short)' : ''}. ${sources}`;

    if (adviceWage > 0 && weeksLeft >= 1) {
        const extraHours = Math.ceil(shortBy / weeksLeft / adviceWage * 2) / 2;
        advice.textContent = `Adding about ${extraHours} hours a week at ${jobLabel(adviceJob)} (${formatMoney(parseFloat(adviceJob.hourly_wage))}/hr) would cover the gap.`;
    }
}

// ---------- MONTH TABS AND RESET ----------

function selectOutlookMonth(offset)
{
    outlookMonthOffset = offset;
    document.getElementById('outlook-this').classList.toggle('active', offset === 0);
    document.getElementById('outlook-next').classList.toggle('active', offset === 1);
    document.getElementById('outlook-this').setAttribute('aria-selected', String(offset === 0));
    document.getElementById('outlook-next').setAttribute('aria-selected', String(offset === 1));
    refreshOutlook();
}

addListener('outlook-this', 'click', () => selectOutlookMonth(0));
addListener('outlook-next', 'click', () => selectOutlookMonth(1));

addListener('outlook-reset', 'click', () => {
    outlookPlan = {};
    saveOutlookPlan();
    buildOutlookPlanRows();
    renderOutlookResults();
});

loadOutlookPlan();

// ---------- START ----------
async function initOutlook()
{
    if (!document.getElementById('outlook-gap-box')) return;

    const { data: { user } } = await supabaseClient.auth.getUser();
    if (!user) return; // budget.js sends the user to the login page

    scheduleUserId = user.id;

    const { data: jobs, error } = await supabaseClient
        .from('jobs')
        .select('*')
        .eq('user_id', user.id)
        .order('created_at', { ascending: true });

    if (error) {
        document.getElementById('outlook-gap-detail').textContent = 'Could not load your jobs for the outlook.';
        return;
    }
    userJobs = jobs || [];
    await refreshOutlook();
}

initOutlook().catch(err => {
    console.error('Budget outlook failed to load:', err);
    const detail = document.getElementById('outlook-gap-detail');
    if (detail) detail.textContent = 'Could not load the outlook. Press F12 to see why.';
});
