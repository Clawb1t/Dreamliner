import type { Connection, ConnectionCondition, ConnectionRule } from "../../../config/schemas/connections.js";
import { asText, fill, lookUp, type Values } from "./template.js";

/** Decides what to do with something that arrived: the first rule that fits, from the top. Pure. */

const number = (text: string): number | null => (text.trim() === "" || !Number.isFinite(Number(text)) ? null : Number(text));

function fits(condition: ConnectionCondition, now: Values, before: Values | null): boolean {
  const read = (values: Values) => asText(condition.field.includes("|") ? fill(`{${condition.field.replace(/[{}]/g, "")}}`, values) : lookUp(condition.field, values)).trim();
  const text = read(now);
  if (condition.op === "exists") return text !== "";
  if (condition.op === "missing") return text === "";
  if (condition.op === "changed") return before !== null && read(before) !== text;
  const have = text.toLowerCase();
  const want = condition.value.trim().toLowerCase();
  switch (condition.op) {
    case "is":
    case "is_not": {
      const [a, b] = [number(have), number(want)];
      const same = have === want || (a !== null && b !== null && a === b);
      return condition.op === "is" ? same : !same;
    }
    case "contains":
      return want !== "" && have.includes(want);
    case "not_contains":
      return want === "" || !have.includes(want);
    case "starts_with":
      return want !== "" && have.startsWith(want);
    case "more_than":
    case "less_than": {
      const [a, b] = [number(have), number(want)];
      return a !== null && b !== null && (condition.op === "more_than" ? a > b : a < b);
    }
  }
}

type Conditions = Pick<ConnectionRule, "match" | "conditions">;
export const ruleFits = (rule: Conditions & { enabled: boolean }, now: Values, before: Values | null): boolean => {
  // One without a field to look at isn't finished. A rule with no finished ones never fits.
  const ready = rule.conditions.filter((condition) => condition.field.trim());
  if (!rule.enabled || !ready.length) return false;
  return rule.match === "any" ? ready.some((item) => fits(item, now, before)) : ready.every((item) => fits(item, now, before));
};

export type Decision = { rule: ConnectionRule | null; show: boolean };

export function decide(connection: Pick<Connection, "rules" | "otherwise">, now: Values, before: Values | null): Decision {
  const rule = connection.rules.find((item) => ruleFits(item, now, before)) ?? null;
  return { rule, show: (rule ? rule.action : connection.otherwise) === "post" };
}

export const looksBack = ({ conditions }: Pick<Conditions, "conditions">): boolean => conditions.some((item) => item.op === "changed");
export const needsPrevious = (connection: Pick<Connection, "rules">): boolean => connection.rules.some((rule) => rule.enabled && looksBack(rule));
