/** The card, its buttons and the colors come from Circus. One form scrolls its questions, several scroll together. */
export const styles = `
.ask-user-forms {max-height:70vh;margin:-6px -6px 2px;padding:6px 6px 0;overflow-y:auto;overscroll-behavior:contain}
.ask-user {grid-template-rows:auto minmax(0,1fr) auto}
.ask-user-seen {animation:none}
.ask-user fieldset {min-width:0;margin:0;padding:0;border:0}
.ask-user-note {color:var(--ink-secondary)}
.ask-user-questions {display:grid;gap:20px}
.ask-user:only-child .ask-user-questions {max-height:56vh;margin:-4px;padding:4px;overflow-y:auto;overscroll-behavior:contain}
.ask-user-questions fieldset {display:grid;gap:8px}
.ask-user-questions legend {margin-bottom:8px;padding:0;font-weight:600;white-space:pre-wrap;overflow-wrap:anywhere}
.ask-user-questions pre {max-height:200px}
.ask-user-options {display:grid;gap:2px;margin-inline:-8px}
.ask-user-options label {display:grid;grid-template-columns:16px minmax(0,1fr);gap:0 10px;padding:6px 8px;border-radius:6px;cursor:pointer}
.ask-user-options label:hover {background:var(--hover)}
.ask-user-options input {width:16px;height:16px;margin:1.5px 0 0;accent-color:var(--chosen-ink);cursor:pointer}
.ask-user-options span {white-space:pre-wrap;overflow-wrap:anywhere}
.ask-user-options .ask-user-note {grid-column:2}
.ask-user textarea {
  display:block;width:100%;max-height:30vh;margin:0;padding:8px;border:0;border-radius:6px;resize:none;field-sizing:content;
  background:var(--sunken-fill);box-shadow:var(--sunken-edge);color:inherit;font:inherit;outline:none;
}
.ask-user textarea::placeholder {color:var(--ink-secondary)}
.ask-user :is(input,textarea,button):focus-visible {outline:2px solid var(--row-focus);outline-offset:-1px}
.ask-user :is(fieldset,button):disabled {opacity:.6}
.ask-user :disabled,.ask-user fieldset:disabled label {cursor:default}
.ask-user [role=alert] {color:var(--err);overflow-wrap:anywhere}
.ask-user [role=alert]:empty {display:none}
`;
