import { handleApi, type Env as ApiEnv } from './api';

interface Env extends ApiEnv {
  ASSETS: { fetch(request: Request | URL): Promise<Response> };
}

// 画面は out/ のファイルから直接配信される。ここに来るのは /api と、ファイルがない URL だけ。
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    if (pathname === '/api' || pathname.startsWith('/api/')) return handleApi(request, env);

    // 番号が URL に入っていた頃のリンク
    const old = pathname.match(/^\/dashboard\/(invoices|projects)\/(\d+)\/?$/);
    if (old) {
      const page = old[1] === 'invoices' ? 'invoices/detail' : 'projects/edit';
      return Response.redirect(`${url.origin}/dashboard/${page}?id=${old[2]}`, 301);
    }

    const notFound = await env.ASSETS.fetch(new URL('/404', url));
    return new Response(notFound.body, { status: 404, headers: notFound.headers });
  },
};
