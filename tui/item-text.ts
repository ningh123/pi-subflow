/**
 * A reported item as one line of text, for the monitor and the cards.
 *
 * Nothing here knows a theme or a run: it is the one place that decides how a value of a report
 * reads, so a short item in a card and the same item in the monitor are written the same way.
 */

/** Whether a value is a plain object, as a reported item and the declaration of a preset are. */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A value as one line of text: a string as it is, and anything else as JSON writes it. */
export function valueText(value: unknown): string {
	if (typeof value === "string") {
		return value === "" ? '""' : value;
	}
	return JSON.stringify(value) ?? String(value);
}

/** A reported item as one line: `key: value; …`, a nested key by its dot path, and anything that is not an object as JSON writes it. */
export function flattenItem(item: unknown): string {
	if (!isRecord(item)) {
		return valueText(item);
	}
	const parts: string[] = [];
	const walk = (value: unknown, path: string): void => {
		if (!isRecord(value)) {
			parts.push(`${path}: ${valueText(value)}`);
			return;
		}
		for (const [key, inner] of Object.entries(value)) {
			walk(inner, path === "" ? key : `${path}.${key}`);
		}
	};
	walk(item, "");
	return parts.join("; ");
}
