/**
 * Transcript state: consolidated text (final) + provisional tail (interim).
 * No DOM access: the textarea wiring lives in main.ts.
 */

export class Transcript {
  #committed = '';
  #interim = '';
  #lastValue = '';
  readonly #onChange: ((value: string) => void) | undefined;

  constructor(onChange?: (value: string) => void) {
    this.#onChange = onChange;
  }

  /** Consolidates `text` onto the end of committed and clears the current interim. */
  appendFinal(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.#committed = this.#join(this.#committed, trimmed);
    this.#interim = '';
    this.#notify();
  }

  /** Replaces the provisional tail (doesn't accumulate); '' removes it. */
  setInterim(text: string): void {
    this.#interim = text;
    this.#notify();
  }

  /** Clears both committed and interim. */
  clear(): void {
    this.#committed = '';
    this.#interim = '';
    this.#notify();
  }

  /** The user hand-edited the textarea: `text` becomes the new committed text. */
  adoptUserEdit(text: string): void {
    this.#committed = text;
    this.#interim = '';
    this.#notify();
  }

  /** committed + interim */
  get value(): string {
    return this.#join(this.#committed, this.#interim);
  }

  get committed(): string {
    return this.#committed;
  }

  /** Joins with a single space, never producing two. */
  #join(base: string, next: string): string {
    if (!next) return base;
    if (!base || base.endsWith(' ')) return base + next;
    return base + ' ' + next;
  }

  /** Notifies only if `value` actually changed since the last notification. */
  #notify(): void {
    const current = this.value;
    if (current === this.#lastValue) return;
    this.#lastValue = current;
    this.#onChange?.(current);
  }
}
