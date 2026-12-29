import type { Catalog } from './scenario.js';
import type { Report } from './run.js';

function escape(text: string) {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function render(data: Catalog | Report, format: 'md' | 'html'): string {
  const html = format === 'html';
  const lines: string[] = [];
  if (html)
    lines.push('<!doctype html><html lang="en"><meta charset="utf-8"><title>Attest</title><body>');

  function line(text: string, level = 0) {
    if (html) {
      const tag = level ? 'h' + level : 'p';
      lines.push('<' + tag + '>' + escape(text) + '</' + tag + '>');
    } else {
      const safe = text
        .replace(/[\r\n]/g, ' ')
        .replace(/[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/g, '\\$&');
      lines.push((level ? '#'.repeat(level) + ' ' : '') + safe);
    }
  }

  function evidence(result: Report['cases'][number]) {
    if (result.reason) line(result.reason);
    for (const step of result.steps) {
      line(step.outcome + ' · ' + step.title, 4);
      if (step.expected !== undefined) line('Expected: ' + JSON.stringify(step.expected));
      if (step.actual !== undefined) line('Actual: ' + JSON.stringify(step.actual));
      if (step.reason) line(step.reason);
    }
    for (const record of result.records) {
      const text = record.model + ' #' + record.id;
      if (html) lines.push('<p><a href="' + escape(record.url) + '">' + escape(text) + '</a></p>');
      else lines.push('[' + text.replace(/[^\w. #]/g, '') + '](<' + record.url + '>)');
    }
  }

  const report = Array.isArray(data) ? undefined : data;
  const catalog = Array.isArray(data) ? data : data.catalog;
  line(report ? 'Attest — ' + report.outcome : 'Attest agreements', 1);
  if (report) {
    line('Spec revision: ' + report.revision + ' · Run: ' + report.tag);
    if (report.target) line('Target: ' + report.target.url + ' / ' + report.target.database);
    if (report.serverVersion) line('Odoo: ' + report.serverVersion);
    if (report.reason) line('Blocked: ' + report.reason);
  }
  for (const agreement of catalog) {
    line(agreement.id + ' — ' + agreement.title, 2);
    line('Source: ' + agreement.source);
    line('Required addons: ' + (agreement.requiredAddons.join(', ') || 'none'));
    for (const step of agreement.steps) line(step.kind + ' · ' + step.title);
    for (const [name, params] of Object.entries(agreement.params)) {
      const result = report?.cases.find((c) => c.scenario === agreement.id && c.name === name);
      line(name + (result ? ' — ' + result.outcome : ''), 3);
      line('Parameters: ' + JSON.stringify(params));
      if (!result) continue;
      evidence(result);
    }
  }
  if (html) lines.push('</body></html>');
  return lines.join('\n\n') + '\n';
}
