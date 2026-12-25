// 請求書の印刷用ページ (backend/resources/views/invoices/pdf.blade.php の移植)。
// ブラウザの印刷画面から PDF として保存する。
import type { Row } from './api';

const esc = (v: unknown) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const yen = (n: number) => `¥${Math.round(n).toLocaleString('en-US')}`;
const jp = (d: string) => `${d.slice(0, 4)}年${d.slice(5, 7)}月${d.slice(8, 10)}日`;
const LABELS: Record<string, string> = { draft: '下書き', sent: '送付済み', paid: '入金済み', overdue: '期限超過' };

const CSS = `
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: 'Hiragino Sans','Noto Sans JP','Yu Gothic',Meiryo,sans-serif; font-size: 13px; color: #1a1a2e; background: #fff; }
  .page { padding: 48px; max-width: 800px; margin: 0 auto; }

  /* ヘッダー */
  .header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 40px; border-bottom: 3px solid #2563eb; padding-bottom: 24px; }
  .brand h1 { font-size: 28px; font-weight: 700; color: #2563eb; letter-spacing: 1px; }
  .brand p { color: #6b7280; font-size: 12px; margin-top: 4px; }
  .invoice-meta { text-align: right; }
  .invoice-meta .invoice-number { font-size: 20px; font-weight: 700; color: #1e293b; }
  .status-badge { display: inline-block; padding: 4px 12px; border-radius: 9999px; font-size: 11px; font-weight: 600; margin-top: 6px; }
  .status-draft { background: #f1f5f9; color: #475569; }
  .status-sent { background: #dbeafe; color: #1d4ed8; }
  .status-paid { background: #dcfce7; color: #15803d; }
  .status-overdue { background: #fee2e2; color: #b91c1c; }

  /* 宛先・差出人 */
  .parties { display: flex; justify-content: space-between; margin-bottom: 36px; }
  .party { width: 48%; }
  .party-label { font-size: 11px; color: #9ca3af; text-transform: uppercase; letter-spacing: 1px; margin-bottom: 6px; }
  .party-name { font-size: 16px; font-weight: 700; color: #1e293b; margin-bottom: 4px; }
  .party-info { font-size: 12px; color: #6b7280; line-height: 1.7; }

  /* 日付情報 */
  .dates { display: flex; gap: 24px; margin-bottom: 36px; background: #f8fafc; border-radius: 8px; padding: 16px 20px; }
  .date-item { }
  .date-label { font-size: 11px; color: #9ca3af; text-transform: uppercase; letter-spacing: 1px; margin-bottom: 4px; }
  .date-value { font-size: 14px; font-weight: 600; color: #1e293b; }

  /* プロジェクト明細 */
  .section-title { font-size: 12px; font-weight: 600; color: #6b7280; text-transform: uppercase; letter-spacing: 1px; margin-bottom: 12px; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 32px; }
  thead tr { background: #1e293b; color: #fff; }
  thead th { padding: 10px 14px; text-align: left; font-size: 12px; font-weight: 600; }
  thead th:last-child { text-align: right; }
  tbody tr { border-bottom: 1px solid #e2e8f0; }
  tbody tr:nth-child(even) { background: #f8fafc; }
  tbody td { padding: 12px 14px; font-size: 13px; color: #374151; }
  tbody td:last-child { text-align: right; font-weight: 600; }

  /* 合計 */
  .totals { margin-left: auto; width: 280px; margin-bottom: 40px; }
  .total-row { display: flex; justify-content: space-between; padding: 8px 0; border-bottom: 1px solid #e2e8f0; font-size: 13px; color: #6b7280; }
  .total-row.final { border-bottom: 2px solid #2563eb; padding: 12px 0; font-size: 16px; font-weight: 700; color: #1e293b; }
  .total-row .label { }
  .total-row .amount { font-weight: 600; color: #374151; }
  .total-row.final .amount { color: #2563eb; font-size: 18px; }

  /* 備考 */
  .notes { background: #f8fafc; border-left: 3px solid #2563eb; padding: 14px 18px; border-radius: 0 6px 6px 0; margin-bottom: 40px; }
  .notes .notes-label { font-size: 11px; color: #9ca3af; text-transform: uppercase; letter-spacing: 1px; margin-bottom: 6px; }
  .notes p { font-size: 13px; color: #374151; line-height: 1.7; white-space: pre-line; }

  /* フッター */
  .footer { border-top: 1px solid #e2e8f0; padding-top: 20px; text-align: center; font-size: 11px; color: #9ca3af; }
  * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  @page { size: A4; margin: 0; }
`;

export function invoiceHtml(invoice: Row, projects: Row[], user: Row): string {
  const dates: [string, string | null][] = [
    ['発行日', invoice.issued_at], ['支払期限', invoice.due_at], ['入金日', invoice.paid_at],
  ];
  return `<!DOCTYPE html>
<html lang="ja"><head><meta charset="UTF-8"><title>${esc(invoice.invoice_number)}</title><style>${CSS}</style></head>
<body><div class="page">
<div class="header">
  <div class="brand"><h1>TimeBridge</h1><p>フリーランス稼働管理プラットフォーム</p></div>
  <div class="invoice-meta"><div class="invoice-number">${esc(invoice.invoice_number)}</div>
  <span class="status-badge status-${esc(invoice.status)}">${esc(LABELS[invoice.status] ?? invoice.status)}</span></div>
</div>
<div class="parties">
  <div class="party"><div class="party-label">請求先</div><div class="party-name">${esc(projects[0]?.client_name ?? '—')} 御中</div></div>
  <div class="party"><div class="party-label">請求元</div><div class="party-name">${esc(user.name)}</div>
  <div class="party-info">${[user.company_name, user.email, user.phone].filter(Boolean).map(esc).join('<br>')}</div></div>
</div>
<div class="dates">${dates.filter(([, d]) => d).map(([l, d]) => `<div class="date-item"><div class="date-label">${l}</div><div class="date-value">${esc(jp(d!))}</div></div>`).join('')}</div>
<div class="section-title">請求明細</div>
<table><thead><tr><th>プロジェクト名</th><th>クライアント</th><th>稼働時間</th><th>時給単価</th><th>金額</th></tr></thead><tbody>
${projects.map((p) => `<tr><td>${esc(p.name)}</td><td>${esc(p.client_name)}</td><td>${(p.minutes / 60).toFixed(1)}h</td><td>${yen(p.hourly_rate)}/h</td><td>${yen((p.minutes / 60) * p.hourly_rate)}</td></tr>`).join('')}
</tbody></table>
<div class="totals">
  <div class="total-row"><span class="label">小計</span><span class="amount">${yen(invoice.subtotal)}</span></div>
  <div class="total-row"><span class="label">消費税（10%）</span><span class="amount">${yen(invoice.tax)}</span></div>
  <div class="total-row final"><span class="label">合計請求金額</span><span class="amount">${yen(invoice.total)}</span></div>
</div>
${invoice.notes ? `<div class="notes"><div class="notes-label">備考</div><p>${esc(invoice.notes)}</p></div>` : ''}
<div class="footer">© ${new Date().getFullYear()} AM Tech (Wataru Sakamoto) — TimeBridge で生成されました</div>
</div></body></html>`;
}
