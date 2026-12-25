// @ts-ignore OpenNext のビルドで生成される
import next from '../.open-next/worker.js';
import { handleApi, type Env } from './api';

export default {
  fetch(request: Request, env: Env, ctx: unknown): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === '/api' || pathname.startsWith('/api/')) return handleApi(request, env);
    return next.fetch(request, env, ctx);
  },
};
