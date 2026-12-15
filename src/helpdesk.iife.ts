// Entry of `dist/helpdesk.min.js` (CYRA-942): one `<script>` line shows the button.
// The settings are the data attributes of the tag itself. `currentScript` is read
// while the file runs: later it is null.

import { mountHelpdesk, mountHelpdeskFromScript } from './helpdesk'

if (typeof document !== 'undefined') {
  const script = document.currentScript
  const mount = () => mountHelpdeskFromScript(script)
  if (document.body) mount()
  else document.addEventListener('DOMContentLoaded', mount)
}

export { mountHelpdesk as mount }
