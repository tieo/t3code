/** What another machine supplied as a name: on one line, without characters that hide or steer text. */
const UNSAFE_NAME_CHARACTERS =
  /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/gu;

export const ENVIRONMENT_LABEL_MAX = 100;

/** `text` on one line and at most `max` characters. */
export const cleanName = (text: string, max: number) =>
  Array.from(text.replace(UNSAFE_NAME_CHARACTERS, " ").trim()).slice(0, max).join("");
