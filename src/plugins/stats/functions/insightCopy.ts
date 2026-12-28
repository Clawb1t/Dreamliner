/**
 * Insight text, written with a template tag that keeps the numbers it prints:
 *
 *   copy`${pct}% of departures (${count} of ${total}) fall within 48 hours of a spike.`
 *   // figures: [pct, count, total]
 *
 * An insight only accepts text made this way, so a number from the data can't be shown without also
 * being carried on the insight. Numbers typed into the sentence itself ("48 hours", "7-day") are
 * fixed wording, and dates and weekday names go in as strings. Nothing has to be guessed back out
 * of the finished sentence afterwards.
 */

declare const brand: unique symbol;

export type InsightCopy = {
  readonly text: string;
  /** The numbers put into the text, exactly as passed in. */
  readonly figures: readonly number[];
  readonly [brand]: true;
};

const FORMAT = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 1 });

export function copy(parts: TemplateStringsArray, ...values: Array<string | number>): InsightCopy {
  const figures: number[] = [];
  let text = parts[0] ?? "";
  values.forEach((value, index) => {
    if (typeof value === "number") {
      figures.push(value);
      text += FORMAT.format(value);
    } else {
      text += value;
    }
    text += parts[index + 1] ?? "";
  });
  return { text, figures } as unknown as InsightCopy;
}
