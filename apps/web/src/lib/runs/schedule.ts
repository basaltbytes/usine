import { Option, Schema } from "effect";

/** The schedule of a schedule loop, in the payload of the ticks that open its runs. */
const ScheduleTick = Schema.Struct({
  tick: Schema.Struct({ cron: Schema.String, tz: Schema.String }),
});
const decodeTick = Schema.decodeUnknownOption(ScheduleTick);

const DAYS = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];
const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const WEEKDAYS = new Set(["1-5", "mon-fri"]);

const two = (value: number) => String(value).padStart(2, "0");

/** Returns the number that `field` is, up to `maximum`, or `undefined` for any other expression. */
const whole = (field: string, maximum: number): number | undefined =>
  /^\d{1,2}$/u.test(field) && Number(field) <= maximum ? Number(field) : undefined;

/** Returns the plural name of the one day of the week that `field` is. */
const dayOf = (field: string): string | undefined => {
  const number = whole(field, 7) ?? DAY_NAMES.indexOf(field.toLowerCase());
  return DAYS[number === 7 ? 0 : number];
};

/** Returns a five-field cron expression in words, or as written if it isn't a common one. */
const cronLabel = (cron: string): string => {
  const [minutes = "", hours = "", day, month, weekday = "", ...rest] = cron.trim().split(/\s+/u);
  if (rest.length > 0 || day !== "*" || month !== "*") return cron;
  if (hours === "*" && weekday === "*") {
    const step = Number(/^\*\/(\d{1,2})$/u.exec(minutes)?.[1]);
    // The steps start again each hour, so a step that doesn't divide it isn't an interval.
    if (step > 1 && step < 60 && 60 % step === 0) return `Every ${step} minutes`;
    const minute = whole(minutes, 59);
    return minute === undefined ? cron : `Every hour at :${two(minute)}`;
  }
  const minute = whole(minutes, 59);
  const hour = whole(hours, 23);
  if (minute === undefined || hour === undefined) return cron;
  const days =
    weekday === "*"
      ? "Every day"
      : WEEKDAYS.has(weekday.toLowerCase())
        ? "Weekdays"
        : dayOf(weekday);
  return days === undefined ? cron : `${days} at ${two(hour)}:${two(minute)}`;
};

/** Returns the canonical name of `zone`, so that `UTC` and `Etc/UTC` are the same. */
const canonicalZone = (zone: string): string => {
  try {
    return new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return zone;
  }
};

/**
 * Returns when the loop of a schedule run runs, such as `Every day at 15:50`, from the payload of
 * the run's event. The schedule's time zone follows if it isn't `viewerZone`. Returns `None` for a
 * run that no schedule opened.
 */
export const scheduleLabel = (
  payload: Schema.Json,
  viewerZone: string = Intl.DateTimeFormat().resolvedOptions().timeZone,
): Option.Option<string> =>
  Option.map(decodeTick(payload), ({ tick: { cron, tz } }) =>
    canonicalZone(tz) === canonicalZone(viewerZone)
      ? cronLabel(cron)
      : `${cronLabel(cron)} (${tz})`,
  );
