import { apiClient } from '@/api/client.ts';

/** 請求書の印刷用ページを別タブで開き、印刷画面（PDF として保存）を表示する */
export async function printInvoice(id: number): Promise<void> {
  // ポップアップブロックを避けるため、クリック直後に開いておく
  const tab = window.open('', '_blank');
  try {
    const { data } = await apiClient.get<string>(`/invoices/${id}/print`, { responseType: 'text' });
    if (!tab) throw new Error('popup blocked');
    tab.document.write(data);
    tab.document.close();
    tab.focus();
    tab.print();
  } catch {
    tab?.close();
    alert('請求書を開けませんでした。ポップアップの許可を確認して、もう一度お試しください。');
  }
}
