export const PREAMBLE_SEPARATOR = "\n\n";

export class PromptNotes {
  private notes: string[] = [];

  add(note: string): void {
    this.notes.push(note);
  }

  prefix(base: string | null): string | null {
    const parts = base === null ? [...this.notes] : [...this.notes, base];
    return parts.length === 0 ? null : parts.join(PREAMBLE_SEPARATOR);
  }

  clear(): void {
    this.notes = [];
  }

  settle(failed: boolean): void {
    if (!failed) {
      this.notes = [];
    }
  }
}
