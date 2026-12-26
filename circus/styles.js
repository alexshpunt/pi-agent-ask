/** Only the layout. Every plate, color, icon, field and button has the styles of Circus. */
export const styles = `
.ask-user-tab {outline:none}
.ask-user-tab .ask-steps {display:flex;gap:4px;flex:1;min-width:0;overflow-x:auto;scrollbar-width:none}
.ask-user-tab .ask-steps button {flex:none}
.ask-context .md {margin:0}
.ask-context .md svg {display:block;max-width:100%;height:auto}
.ask-answer {padding:8px}
.ask-user-tab>.ask-answer {overflow:auto}
.ask-answer .ask,.reply-block .ask {margin:0}
.ask-user-tab .ask,.reply-block .ask {animation:none}
.ask-head {display:flex;align-items:flex-start;gap:8px}
.ask-head strong {flex:1;min-width:0;white-space:pre-line}
.ask-head .iconbtn {margin:-4px -6px -4px 0}
.ask-options {display:grid;gap:6px}
.ask-row.view-row {width:100%;height:auto;min-height:36px;padding-block:7px}
.ask-row.view-row span:not(.ico) {white-space:normal;overflow-wrap:anywhere}
.ask-row.view-row small {flex:0 1 auto;max-width:60%;text-align:right;overflow-wrap:anywhere}
.ask-row.view-row .ask-key {flex:none;width:16px;text-align:center}
.ask-list {flex:1;min-height:0;overflow:auto;padding:8px 12px 16px}
.ask-group {display:flex;align-items:center;gap:8px;min-height:32px;margin:8px 0 6px}
.ask-group strong {flex:1;min-width:0;font-weight:600}
:is(.ask-head,.ask-group) small {color:var(--ink-secondary);font-size:12px}
.ask-list .ask-options+.ask-group {margin-top:20px}
.ask-end {flex:none;padding:8px 12px 12px}
.ask-end .launch-error {margin:0}
.ask-end .launch-error+.ask-actions {margin-top:12px}
.reply-block .ask~* .ask-actions {margin-top:12px}
.reply-block .launch-error {margin:12px 0}
.ask-call.view-row {width:100%;margin-bottom:8px}
.ask-call.view-row>svg:last-child {color:var(--ink-secondary);stroke:currentColor}
`;
