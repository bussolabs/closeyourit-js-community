// @vitest-environment node
import { expect, it } from 'vitest'
import { mountVisualReport } from '../src/visualReport'
import { mount } from '../src/visualReport.iife'

it('imports both optional entries safely without a document', () => {
  for (const create of [mountVisualReport, mount]) {
    const report = create({ enabled: true })
    report.select()
    report.close()
    report.unmount()
    expect(report.getDraft()).toBeNull()
  }
})
