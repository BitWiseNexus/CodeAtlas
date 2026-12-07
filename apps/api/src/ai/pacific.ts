/**
 * The Gemini API counts requests per day in Pacific time: the quota resets at midnight in
 * Los Angeles, whatever the season. These helpers name that day and find its end.
 */

const PACIFIC = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function parts(date: Date): { day: string; secondsIntoDay: number; hour: number } {
  const fields = new Map(PACIFIC.formatToParts(date).map((part) => [part.type, part.value]));
  const number = (type: Intl.DateTimeFormatPartTypes) => Number(fields.get(type) ?? '0');
  const hour = number('hour');
  return {
    day: `${fields.get('year') ?? ''}-${fields.get('month') ?? ''}-${fields.get('day') ?? ''}`,
    secondsIntoDay: hour * 3600 + number('minute') * 60 + number('second'),
    hour,
  };
}

/** The Pacific calendar day a moment falls on, as `YYYY-MM-DD`. */
export function pacificDay(date: Date): string {
  return parts(date).day;
}

/** The next midnight in Pacific time after the given moment. */
export function nextPacificMidnight(date: Date): Date {
  const wholeSecond = Math.floor(date.getTime() / 1000) * 1000;
  let candidate = wholeSecond + (24 * 3600 - parts(date).secondsIntoDay) * 1000;
  // On the two days a year the clocks change, a day has 23 or 25 hours, and adding what
  // is left of 24 lands an hour off.
  const landed = parts(new Date(candidate)).hour;
  if (landed === 23) {
    candidate += 3600 * 1000;
  } else if (landed === 1) {
    candidate -= 3600 * 1000;
  }
  return new Date(candidate);
}
