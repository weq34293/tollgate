// The one terminal-escape recipe, shared by lint.js (termSafe
// for policy-derived strings) and amount.js (showAmount's error
// echo). It lives in this leaf module because lint imports
// amount: a copy in each drifted independently (2026-12-26
// audit — the two regexes happened to match over the whole BMP,
// verified by probe, but nothing pinned them together).
//
// Render an untrusted string into a human line without terminal
// injection: arbitrary JSON text with a raw newline/CR/ANSI ESC
// interpolated into a CLI line forges verdict lines or clears
// and overwrites the real one in the owner's terminal (the
// dashboard esc()s for HTML; text sinks need the same
// discipline). Control chars render as visible \xNN escapes;
// honest names and StrKeys are printable and pass through
// byte-identical. Bidi and zero-width format chars escape too:
// they carry no glyph but reorder/hide the line they ride in,
// which is the same forgery with quieter bytes.
export const termSafe = (s) => String(s).replace(
  /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g,
  (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
