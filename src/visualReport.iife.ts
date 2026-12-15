import { mountVisualReport } from './visualReport'

const script = typeof document === 'undefined' ? null : document.currentScript
// Even DOMContentLoaded is observed only after explicit activation.
if (script?.getAttribute('data-enabled') === 'true') {
  const mount = (): void => {
    mountVisualReport({ enabled: true })
  }
  if (document.body) mount()
  else document.addEventListener('DOMContentLoaded', mount, { once: true })
}

export { mountVisualReport as mount }
