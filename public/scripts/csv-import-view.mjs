import { t } from './i18n.mjs';
import { readCsvLedger, csvBackup } from './csv-import.mjs';

const formats = { splitwise: 'Splitwise 导出', generic: '通用表格' };

// Converts a chosen CSV into a ledger backup file for the normal import preview.
export async function csvImportFile(file) {
  const text = await file.text(),
    parsed = readCsvLedger(text),
    title = file.name.replace(/\.csv$/i, '').trim() || t('导入的账本');
  const backup = csvBackup(parsed, {
    title,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  return {
    parsed,
    file: new File([JSON.stringify(backup)], 'csv-import.json', { type: 'application/json' }),
    notes: (escape) => {
      const lines = [
        t('识别为：{format}', { format: t(formats[parsed.format]) }),
        parsed.paymentCount
          ? t('{count}笔转账记录会计入还款流水，抵扣对应的欠款。', {
              count: parsed.paymentCount,
            })
          : '',
        parsed.approximateCount
          ? t(
              '{count}笔账单的原始分摊无法还原。已按净额估算各人垫付和自用金额，保留总支出和个人净额。',
              {
                count: parsed.approximateCount,
              },
            )
          : '',
      ].filter(Boolean);
      const skipped = parsed.skipped.length
        ? `<details><summary>${t('{count}行未导入', { count: parsed.skipped.length })}</summary><ul>${parsed.skipped
            .slice(0, 50)
            .map(
              (row) =>
                `<li>${escape(t('第{line}行：{reason}', { line: row.line, reason: t(row.reason, row.params) }))}</li>`,
            )
            .join('')}</ul></details>`
        : '';
      return `<div class="csv-import-notes">${lines.map((line) => `<p class="form-hint">${escape(line)}</p>`).join('')}${skipped}</div>`;
    },
  };
}
