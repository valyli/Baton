// Commands a Session's agent detached from its CC process (nohup/setsid). They do not
// change the status; rows show a count badge and the first command with its run time.
export function detachedJobCount(session) {
  var jobs = Array.isArray(session && session.detachedJobs) ? session.detachedJobs : [];
  return jobs.length ? Math.max(Number(session.detachedJobCount) || 0, jobs.length) : 0;
}

export function formatRunTime(startedAt, now) {
  var ms = (now || Date.now()) - Date.parse(startedAt);
  if (!Number.isFinite(ms)) return '';
  var minutes = Math.max(0, Math.floor(ms / 60000));
  if (minutes < 1) return '<1m';
  if (minutes < 60) return minutes + 'm';
  var hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + 'h ' + (minutes % 60) + 'm';
  return Math.floor(hours / 24) + 'd ' + (hours % 24) + 'h';
}

function jobLine(job, now) {
  var runTime = formatRunTime(job.startedAt, now);
  return (job.cmd || 'pid ' + job.pid) + (runTime ? ' · ' + runTime : '');
}

export function detachedSummary(session, now) {
  var count = detachedJobCount(session);
  if (!count) return '';
  return 'Detached: ' + jobLine(session.detachedJobs[0], now) + (count > 1 ? ' (+' + (count - 1) + ' more)' : '');
}

export function detachedTitle(session, now) {
  var count = detachedJobCount(session);
  if (!count) return '';
  var lines = session.detachedJobs.map(function (job) { return jobLine(job, now); });
  if (count > lines.length) lines.push('+' + (count - lines.length) + ' more');
  lines.push('Detached from the agent: Baton is not told when they finish.');
  return lines.join('\n');
}
