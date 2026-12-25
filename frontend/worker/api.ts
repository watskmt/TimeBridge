// Laravel 版 API (backend/) を Cloudflare Workers + D1 に移植したもの。
// パスとレスポンスの形は Laravel 版に合わせている。金額は数値、日付は YYYY-MM-DD で返す。
import { invoiceHtml } from './invoice';

interface Statement {
  bind(...values: unknown[]): Statement;
  first<T = Row>(): Promise<T | null>;
  all<T = Row>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { last_row_id: number; changes: number } }>;
}
export interface Env {
  DB: { prepare(sql: string): Statement; batch(statements: Statement[]): Promise<unknown> };
}
export type Row = Record<string, any>;
type Input = Record<string, unknown>;

class HttpError extends Error {
  constructor(public status: number, message: string, public errors?: Record<string, string[]>) {
    super(message);
  }
}

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const now = () => new Date().toISOString();
const round2 = (n: number) => Math.round(n * 100) / 100;

// ===== 日付（日本時間） =====
const today = () => new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
const addDays = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400_000).toISOString().slice(0, 10);
/** 今月から offset か月ずらした YYYY-MM */
const monthOf = (offset = 0) => {
  const [y, m] = today().split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1 + offset, 1)).toISOString().slice(0, 7);
};

// ===== 認証 =====
const hex = (buf: ArrayBuffer | Uint8Array) =>
  [...new Uint8Array(buf as ArrayBuffer)].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (s: string) =>
  hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
const ITERATIONS = 100_000; // Workers の PBKDF2 の上限

async function pbkdf2(password: string, salt: string, iterations: number) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations }, key, 256));
}
export async function hashPassword(password: string) {
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  return `pbkdf2$${ITERATIONS}$${salt}$${await pbkdf2(password, salt, ITERATIONS)}`;
}
async function checkPassword(password: string, stored: string) {
  const [, iterations, salt, hash] = stored.split('$');
  if (!iterations || !salt || !hash) return false;
  const actual = await pbkdf2(password, salt, Number(iterations));
  let diff = actual.length ^ hash.length;
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ hash.charCodeAt(i);
  return diff === 0;
}
const publicUser = ({ password: _password, ...user }: Row) => user;

// ===== 入力チェック =====
type Rule = (value: unknown, input: Input) => string | null;
interface Field { required?: boolean; nullable?: boolean; rules: Rule[] }

const text = (max = 65535): Rule => (v) =>
  typeof v !== 'string' ? 'must be a string.' : v.length > max ? `must not be greater than ${max} characters.` : null;
const numeric = (min: number): Rule => (v) =>
  (typeof v !== 'number' && typeof v !== 'string') || v === '' || !Number.isFinite(Number(v)) ? 'must be a number.'
    : Number(v) < min ? `must be at least ${min}.` : null;
const integer = (min: number, max: number): Rule => (v) =>
  !Number.isInteger(Number(v)) || v === '' || typeof v === 'boolean' ? 'must be an integer.'
    : Number(v) < min || Number(v) > max ? `must be between ${min} and ${max}.` : null;
const oneOf = (...values: string[]): Rule => (v) => (values.includes(v as string) ? null : 'is invalid.');
const isDate = (v: unknown): v is string =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) && !Number.isNaN(Date.parse(v)) &&
  new Date(`${v.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) === v.slice(0, 10);
const date: Rule = (v) => (isDate(v) ? null : 'must be a valid date.');
const after = (field: string): Rule => (v, input) =>
  isDate(input[field]) && isDate(v) && v.slice(0, 10) <= (input[field] as string).slice(0, 10)
    ? `must be a date after ${field}.` : null;
const notFuture: Rule = (v) =>
  isDate(v) && v.slice(0, 10) > today() ? 'must be a date before or equal to today.' : null;
const email: Rule = (v) =>
  typeof v === 'string' && /^[^\s@]+@[^\s@]+$/.test(v) ? null : 'must be a valid email address.';

function validate(input: Input, fields: Record<string, Field>, partial = false): Row {
  const errors: Record<string, string[]> = {};
  const out: Row = {};
  for (const [name, field] of Object.entries(fields)) {
    const value = input[name] === '' ? null : input[name];
    const label = `The ${name.replaceAll('_', ' ')} field`;
    if (value === undefined && (partial || !field.required)) continue;
    if (value === undefined || value === null) {
      if (field.nullable) out[name] = null;
      else errors[name] = [`${label} is required.`];
      continue;
    }
    const messages = field.rules.map((r) => r(value, input)).filter((m) => m !== null);
    if (messages.length) errors[name] = messages.map((m) => `${label} ${m}`);
    else out[name] = value;
  }
  const first = Object.values(errors)[0]?.[0];
  if (first) throw new HttpError(422, first, errors);
  return out;
}
const day = (row: Row, ...names: string[]) => {
  for (const n of names) if (row[n]) row[n] = String(row[n]).slice(0, 10);
  return row;
};
const num = (row: Row, ...names: string[]) => {
  for (const n of names) if (row[n] !== undefined && row[n] !== null) row[n] = Number(row[n]);
  return row;
};

const req = (...rules: Rule[]): Field => ({ required: true, rules });
const opt = (...rules: Rule[]): Field => ({ nullable: true, rules });
const PROJECT_FIELDS = {
  name: req(text(255)),
  client_name: req(text(255)),
  description: opt(text()),
  status: req(oneOf('planning', 'in_progress', 'inspection', 'completed')),
  start_date: req(date),
  end_date: req(date, after('start_date')),
  budget_amount: req(numeric(0)),
  hourly_rate: req(numeric(0)),
};
const ENTRY_FIELDS = {
  duration_minutes: req(integer(1, 1440)),
  date: req(date, notFuture),
  description: opt(text(500)),
};

// ===== 本体 =====
class Api {
  private params: URLSearchParams;
  constructor(private env: Env, private request: Request, private user: Row) {
    this.params = new URL(request.url).searchParams;
  }

  // --- DB ヘルパー（列名はすべてコード側の定数。値は必ず bind する） ---
  private sql = (q: string, ...v: unknown[]) => this.env.DB.prepare(q).bind(...v);
  private all = async (q: string, ...v: unknown[]) => (await this.sql(q, ...v).all()).results;

  private async insert(table: string, values: Row): Promise<number> {
    const row: Row = { ...values, created_at: now(), updated_at: now() };
    const keys = Object.keys(row);
    const r = await this.sql(
      `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`,
      ...Object.values(row)).run();
    return r.meta.last_row_id;
  }
  private async update(table: string, id: number, values: Row) {
    const row: Row = { ...values, updated_at: now() };
    await this.sql(
      `UPDATE ${table} SET ${Object.keys(row).map((k) => `${k} = ?`).join(',')} WHERE id = ?`,
      ...Object.values(row), id).run();
  }
  private async own(table: string, id: unknown): Promise<Row> {
    const row = await this.sql(`SELECT * FROM ${table} WHERE id = ? AND deleted_at IS NULL`, id).first();
    if (!row) throw new HttpError(404, 'Not found.');
    if (row.user_id !== this.user.id) throw new HttpError(403, 'This action is unauthorized.');
    return row;
  }
  private allow(ok: boolean) {
    if (!ok) throw new HttpError(403, 'This action is unauthorized.');
  }
  private async paginate(table: string, where: string[], values: unknown[], order: string, perPage: number) {
    const cond = ['user_id = ?', 'deleted_at IS NULL', ...where].join(' AND ');
    const args = [this.user.id, ...values];
    const page = Math.max(1, Math.floor(Number(this.params.get('page')) || 1));
    const total = (await this.sql(`SELECT COUNT(*) AS n FROM ${table} WHERE ${cond}`, ...args).first())!.n as number;
    const data = await this.all(
      `SELECT * FROM ${table} WHERE ${cond} ORDER BY ${order} LIMIT ? OFFSET ?`, ...args, perPage, (page - 1) * perPage);
    return { data, current_page: page, last_page: Math.max(1, Math.ceil(total / perPage)), per_page: perPage, total };
  }
  private async body(): Promise<Input> {
    try {
      const b = await this.request.json();
      if (b && typeof b === 'object' && !Array.isArray(b)) return b as Input;
    } catch { /* 下で 422 */ }
    throw new HttpError(422, 'The request body must be a JSON object.');
  }

  private async withProject(entries: Row[]) {
    const projects = new Map((await this.all('SELECT * FROM projects WHERE user_id = ?', this.user.id)).map((p) => [p.id, p]));
    return entries.map((e) => ({ ...e, project: projects.get(e.project_id) ?? null })) as Row[];
  }
  private minutes = async (projectId: number) =>
    (await this.sql('SELECT COALESCE(SUM(duration_minutes),0) AS m FROM time_entries WHERE project_id = ? AND deleted_at IS NULL', projectId).first())!.m as number;
  private projectsWithMinutes = (where = '', ...values: unknown[]) => this.all(
    `SELECT p.*, COALESCE((SELECT SUM(t.duration_minutes) FROM time_entries t WHERE t.project_id = p.id AND t.deleted_at IS NULL),0) AS minutes
     FROM projects p WHERE p.user_id = ? AND p.deleted_at IS NULL ${where} ORDER BY p.id`, this.user.id, ...values);

  // --- プロフィール ---
  me = () => json(publicUser(this.user));
  async updateProfile() {
    const v = validate(await this.body(), {
      name: req(text(255)), phone: opt(text(20)), company_name: opt(text(255)), tax_id: opt(text(50)),
    }, true);
    await this.update('users', this.user.id, v);
    const user = await this.sql('SELECT * FROM users WHERE id = ?', this.user.id).first();
    return json({ message: 'Profile updated successfully', user: publicUser(user!) });
  }

  // --- プロジェクト ---
  async listProjects() {
    const where: string[] = [], values: unknown[] = [];
    const status = this.params.get('status'), search = this.params.get('search');
    if (status) { where.push('status = ?'); values.push(status); }
    if (search) { where.push('(instr(lower(name), lower(?)) > 0 OR instr(lower(client_name), lower(?)) > 0)'); values.push(search, search); }
    return json(await this.paginate('projects', where, values, 'created_at DESC, id DESC', 15));
  }
  async createProject() {
    const v = validate(await this.body(), PROJECT_FIELDS);
    num(day(v, 'start_date', 'end_date'), 'budget_amount', 'hourly_rate');
    const id = await this.insert('projects', { ...v, user_id: this.user.id });
    return json({ message: 'Project created successfully', project: await this.own('projects', id) }, 201);
  }
  async showProject(id: string) {
    const project = await this.own('projects', id);
    const time_entries = await this.all('SELECT * FROM time_entries WHERE project_id = ? AND deleted_at IS NULL ORDER BY date DESC, id DESC', project.id);
    const inspection = await this.sql('SELECT * FROM inspections WHERE project_id = ? AND deleted_at IS NULL ORDER BY id LIMIT 1', project.id).first();
    return json({ ...project, time_entries, inspection: inspection && parseInspection(inspection) });
  }
  async updateProject(id: string) {
    const project = await this.own('projects', id);
    const input = await this.body();
    // 片方の日付だけ変更されたときも前後関係を確認する
    const merged = { ...input };
    if (input.end_date !== undefined || input.start_date !== undefined) {
      merged.start_date ??= project.start_date;
      merged.end_date ??= project.end_date;
    }
    const v = validate(merged, PROJECT_FIELDS, true);
    num(day(v, 'start_date', 'end_date'), 'budget_amount', 'hourly_rate');
    await this.update('projects', project.id, v);
    return json({ message: 'Project updated successfully', project: await this.own('projects', id) });
  }
  async deleteProject(id: string) {
    const project = await this.own('projects', id);
    this.allow(!['inspection', 'completed'].includes(project.status));
    await this.update('projects', project.id, { deleted_at: now() });
    return json({ message: 'Project deleted successfully' });
  }
  async projectSummary(id: string) {
    const p = await this.own('projects', id);
    const hours = (await this.minutes(p.id)) / 60;
    const earnings = hours * p.hourly_rate;
    const count = (await this.sql('SELECT COUNT(*) AS n FROM time_entries WHERE project_id = ? AND deleted_at IS NULL', p.id).first())!.n;
    return json({
      id: p.id, name: p.name, client_name: p.client_name, status: p.status,
      total_hours: hours, total_earnings: earnings, budget_amount: p.budget_amount,
      budget_remaining: p.budget_amount - earnings,
      progress_percentage: p.budget_amount ? Math.min(100, (earnings / p.budget_amount) * 100) : 0,
      is_over_budget: earnings > p.budget_amount, time_entries_count: count,
    });
  }

  // --- 稼働時間 ---
  async listEntries() {
    const where: string[] = [], values: unknown[] = [];
    const [from, to, project] = ['start_date', 'end_date', 'project_id'].map((k) => this.params.get(k));
    if (from && to) { where.push('date BETWEEN ? AND ?'); values.push(from.slice(0, 10), to.slice(0, 10)); }
    if (project) { where.push('project_id = ?'); values.push(Number(project)); }
    const page = await this.paginate('time_entries', where, values, 'date DESC, created_at DESC, id DESC', 50);
    return json({ ...page, data: await this.withProject(page.data) });
  }
  private entry = async (id: unknown) => (await this.withProject([await this.own('time_entries', id)]))[0]!;
  async createEntry() {
    const v = validate(await this.body(), {
      project_id: req(integer(1, Number.MAX_SAFE_INTEGER)), ...ENTRY_FIELDS, started_at: opt(date), ended_at: opt(date),
    });
    num(day(v, 'date'), 'project_id', 'duration_minutes');
    await this.own('projects', v.project_id);
    const id = await this.insert('time_entries', { ...v, user_id: this.user.id });
    return json({ message: 'Time entry created successfully', time_entry: await this.entry(id) }, 201);
  }
  showEntry = async (id: string) => json(await this.entry(id));
  async updateEntry(id: string) {
    const entry = await this.own('time_entries', id);
    const v = validate(await this.body(), ENTRY_FIELDS, true);
    await this.update('time_entries', entry.id, num(day(v, 'date'), 'duration_minutes'));
    return json({ message: 'Time entry updated successfully', time_entry: await this.entry(id) });
  }
  async deleteEntry(id: string) {
    const entry = await this.own('time_entries', id);
    await this.update('time_entries', entry.id, { deleted_at: now() });
    return json({ message: 'Time entry deleted successfully' });
  }
  private async entriesBetween(from: string, to: string) {
    return this.withProject(await this.all(
      'SELECT * FROM time_entries WHERE user_id = ? AND deleted_at IS NULL AND date BETWEEN ? AND ? ORDER BY date, id', this.user.id, from, to));
  }
  async entrySummary(period: string) {
    const hours = (es: Row[]) => es.reduce((s, e) => s + e.duration_minutes, 0) / 60;
    const earnings = (es: Row[]) => es.reduce((s, e) => s + (e.duration_minutes / 60) * (e.project?.hourly_rate ?? 0), 0);
    const dateParam = (name: string, fallback: string) => {
      const v = this.params.get(name) ?? fallback;
      if (!isDate(v)) throw new HttpError(422, `The ${name} field must be a valid date.`);
      return v.slice(0, 10);
    };
    if (period === 'daily') {
      const d = dateParam('date', today());
      const entries = await this.entriesBetween(d, d);
      const data: Row = {};
      for (const [id, es] of Object.entries(groupBy(entries, (e) => String(e.project_id)))) {
        data[id] = { project: es[0]!.project, total_minutes: hours(es) * 60, total_hours: hours(es), earnings: earnings(es) };
      }
      return json({ period, date: d, data, total_hours: hours(entries), total_earnings: earnings(entries) });
    }
    if (period === 'weekly') {
      const weekday = (new Date(`${today()}T00:00:00Z`).getUTCDay() + 6) % 7; // 月曜始まり
      const from = dateParam('start_date', addDays(today(), -weekday));
      const to = addDays(from, 6);
      const entries = await this.entriesBetween(from, to);
      return json({ period, start_date: from, end_date: to, total_hours: hours(entries), total_earnings: earnings(entries), entries });
    }
    if (period === 'monthly') {
      const [y, m] = monthOf().split('-');
      const year = Number(this.params.get('year') ?? y), month = Number(this.params.get('month') ?? m);
      if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) throw new HttpError(422, 'Invalid month.');
      const ym = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
      const entries = await this.entriesBetween(`${ym}-01`, `${ym}-31`);
      const daily_summary: Row = {};
      for (const [d, es] of Object.entries(groupBy(entries, (e) => e.date))) daily_summary[d] = { date: d, hours: hours(es), earnings: earnings(es) };
      return json({ period, year, month, total_hours: hours(entries), total_earnings: earnings(entries), daily_summary });
    }
    return json({ message: 'Invalid period' }, 400);
  }
  async projectReport(id: string) {
    const project = await this.own('projects', id);
    const entries = await this.all('SELECT * FROM time_entries WHERE project_id = ? AND deleted_at IS NULL ORDER BY date DESC, id DESC', project.id);
    const total_hours = entries.reduce((s, e) => s + e.duration_minutes, 0) / 60;
    return json({ project, total_hours, total_earnings: total_hours * project.hourly_rate, entries_count: entries.length, entries });
  }

  // --- 請求書 ---
  async listInvoices() {
    const where: string[] = [], values: unknown[] = [];
    const [status, year, month] = ['status', 'year', 'month'].map((k) => this.params.get(k));
    if (status) { where.push('status = ?'); values.push(status); }
    if (year && month) { where.push('substr(issued_at,1,7) = ?'); values.push(`${year}-${month.padStart(2, '0')}`); }
    const page = await this.paginate('invoices', where, values, 'issued_at DESC, id DESC', 20);
    return json({ ...page, data: page.data.map(parseInvoice) });
  }
  private invoice = async (id: unknown) => parseInvoice(await this.own('invoices', id));
  async createInvoice() {
    const input = await this.body();
    const v = day(validate(input, { issued_at: req(date), due_at: req(date, after('issued_at')), notes: opt(text()) }), 'issued_at', 'due_at');
    const raw = input.project_ids;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 50 || !raw.every((i) => Number.isInteger(Number(i)))) {
      const m = 'The project ids field must contain 1 to 50 projects.';
      throw new HttpError(422, m, { project_ids: [m] });
    }
    const ids = [...new Set(raw.map(Number))];
    const projects = await this.projectsWithMinutes(`AND p.id IN (${ids.map(() => '?').join(',')})`, ...ids);
    if (projects.length !== ids.length) return json({ message: 'Some projects not found or unauthorized' }, 403);
    const subtotal = round2(projects.reduce((s, p) => s + (p.minutes / 60) * p.hourly_rate, 0));
    const tax = round2(subtotal * 0.1);
    const prefix = `INV-${monthOf().replace('-', '')}-`;
    // 番号は当月の最大値 + 1。同時作成でぶつかったら取り直す
    for (let attempt = 0; ; attempt++) {
      const last = (await this.sql('SELECT MAX(CAST(substr(invoice_number, ?) AS INTEGER)) AS n FROM invoices WHERE substr(invoice_number, 1, ?) = ?', prefix.length + 1, prefix.length, prefix).first())!.n as number | null;
      try {
        const id = await this.insert('invoices', {
          ...v, user_id: this.user.id, project_ids: JSON.stringify(ids),
          invoice_number: prefix + String((last ?? 0) + 1).padStart(4, '0'),
          subtotal, tax, total: round2(subtotal + tax), status: 'draft',
        });
        return json({ message: 'Invoice created successfully', invoice: await this.invoice(id) }, 201);
      } catch (e) {
        if (attempt >= 3 || !String(e).includes('UNIQUE')) throw e;
      }
    }
  }
  showInvoice = async (id: string) => json({ ...(await this.invoice(id)), user: publicUser(this.user) });
  async updateInvoice(id: string) {
    const invoice = await this.own('invoices', id);
    this.allow(invoice.status === 'draft');
    const input = await this.body();
    const v = validate(input, { issued_at: req(date), due_at: req(date), notes: opt(text()) }, true);
    await this.update('invoices', invoice.id, day(v, 'issued_at', 'due_at'));
    return json({ message: 'Invoice updated successfully', invoice: await this.invoice(id) });
  }
  async deleteInvoice(id: string) {
    const invoice = await this.own('invoices', id);
    this.allow(invoice.status === 'draft');
    await this.update('invoices', invoice.id, { deleted_at: now() });
    return json({ message: 'Invoice deleted successfully' });
  }
  async sendInvoice(id: string) {
    const invoice = await this.own('invoices', id);
    this.allow(invoice.status === 'draft');
    await this.update('invoices', invoice.id, { status: 'sent' });
    return json({ message: 'Invoice sent successfully', invoice: await this.invoice(id) });
  }
  async payInvoice(id: string) {
    const invoice = await this.own('invoices', id);
    this.allow(invoice.status !== 'paid');
    await this.update('invoices', invoice.id, { status: 'paid', paid_at: today() });
    return json({ message: 'Invoice marked as paid', invoice: await this.invoice(id) });
  }
  async printInvoice(id: string) {
    const invoice = await this.invoice(id);
    const all = await this.all(
      `SELECT p.*, COALESCE((SELECT SUM(t.duration_minutes) FROM time_entries t WHERE t.project_id = p.id AND t.deleted_at IS NULL),0) AS minutes
       FROM projects p WHERE p.user_id = ?`, this.user.id);
    const projects = all.filter((p) => invoice.project_ids.includes(p.id));
    return new Response(invoiceHtml(invoice, projects, this.user), {
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  // --- 検収 ---
  private async inspection(id: unknown) {
    const row = parseInspection(await this.own('inspections', id));
    const project = await this.sql('SELECT * FROM projects WHERE id = ?', row.project_id).first();
    const comments = await this.all('SELECT * FROM inspection_comments WHERE inspection_id = ? ORDER BY id', row.id);
    return { ...row, project, comments } as Row;
  }
  async listInspections() {
    const status = this.params.get('status');
    const page = await this.paginate('inspections', status ? ['status = ?'] : [], status ? [status] : [], 'created_at DESC, id DESC', 20);
    return json({ ...page, data: await this.withProject(page.data.map(parseInspection)) });
  }
  private checklist(value: unknown) {
    if (!Array.isArray(value) || value.length > 200 || !value.every((i) => i && typeof i.title === 'string' && i.title)) {
      throw new HttpError(422, 'The checklist field is invalid.');
    }
    return JSON.stringify(value.map((i) => ({
      id: typeof i.id === 'string' ? i.id : crypto.randomUUID(), title: i.title,
      description: typeof i.description === 'string' ? i.description : null, completed: i.completed === true,
    })));
  }
  async createInspection() {
    const input = await this.body();
    const v = validate(input, { project_id: req(integer(1, Number.MAX_SAFE_INTEGER)) });
    const project = await this.own('projects', Number(v.project_id));
    const id = await this.insert('inspections', {
      project_id: project.id, user_id: this.user.id, status: 'pending',
      checklist: input.checklist ? this.checklist(input.checklist) : null,
    });
    return json({ message: 'Inspection created successfully', inspection: await this.inspection(id) }, 201);
  }
  showInspection = async (id: string) => json(await this.inspection(id));
  private async editable(id: string) {
    const row = await this.own('inspections', id);
    this.allow(row.status !== 'approved');
    return row;
  }
  async updateInspection(id: string) {
    const row = await this.editable(id);
    const input = await this.body();
    if (input.checklist !== undefined) await this.update('inspections', row.id, { checklist: this.checklist(input.checklist) });
    return json({ message: 'Inspection updated successfully', inspection: await this.inspection(id) });
  }
  async deleteInspection(id: string) {
    const row = await this.own('inspections', id);
    this.allow(row.status === 'pending');
    await this.update('inspections', row.id, { deleted_at: now() });
    return json({ message: 'Inspection deleted successfully' });
  }
  async approve(id: string) {
    const row = await this.editable(id);
    await this.update('inspections', row.id, { status: 'approved', approved_by: this.user.id, approved_at: now() });
    await this.update('projects', row.project_id, { status: 'completed' });
    return json({ message: 'Inspection approved', inspection: await this.inspection(id) });
  }
  async reject(id: string) {
    const row = await this.editable(id);
    const v = validate(await this.body(), { reason: req(text(500)) });
    await this.update('inspections', row.id, { status: 'rejected', rejection_reason: v.reason });
    return json({ message: 'Inspection rejected', inspection: await this.inspection(id) });
  }
  async addComment(id: string) {
    const row = await this.own('inspections', id);
    const v = validate(await this.body(), { comment: req(text(1000)) });
    const commentId = await this.insert('inspection_comments', { inspection_id: row.id, user_id: this.user.id, comment: v.comment });
    const comment = await this.sql('SELECT * FROM inspection_comments WHERE id = ?', commentId).first();
    return json({ message: 'Comment added successfully', comment: { ...comment, user: publicUser(this.user) } }, 201);
  }

  // --- ダッシュボード ---
  /** YYYY-MM ごとの稼働時間と売上 */
  private async monthly() {
    const rows = await this.all(
      `SELECT substr(t.date,1,7) AS ym, SUM(t.duration_minutes)/60.0 AS hours,
              SUM(CASE WHEN p.deleted_at IS NULL THEN t.duration_minutes/60.0*p.hourly_rate ELSE 0 END) AS earnings
       FROM time_entries t JOIN projects p ON p.id = t.project_id
       WHERE t.user_id = ? AND t.deleted_at IS NULL GROUP BY ym`, this.user.id);
    const map = new Map(rows.map((r) => [r.ym as string, r]));
    return (ym: string) => ({ hours: (map.get(ym)?.hours ?? 0) as number, earnings: (map.get(ym)?.earnings ?? 0) as number });
  }
  private active = () => this.projectsWithMinutes("AND p.status IN ('planning','in_progress','inspection')");
  async dashboardSummary() {
    const month = await this.monthly();
    const cur = month(monthOf()), last = month(monthOf(-1));
    const unpaid = (await this.sql("SELECT COUNT(*) AS n, COALESCE(SUM(total),0) AS total FROM invoices WHERE user_id = ? AND deleted_at IS NULL AND status IN ('draft','sent')", this.user.id).first())!;
    return json({ summary: {
      current_month_earnings: cur.earnings, current_month_hours: cur.hours,
      last_month_earnings: last.earnings, last_month_hours: last.hours,
      earnings_growth: last.earnings > 0 ? ((cur.earnings - last.earnings) / last.earnings) * 100 : 0,
      total_unpaid: unpaid.total, unpaid_invoices_count: unpaid.n,
      active_projects: (await this.active()).length,
      work_rate: round2(Math.min(100, (cur.hours / (22 * 8)) * 100)), // 22日 × 8時間
    } });
  }
  async chartData(metric: string) {
    if (metric === 'sales' || metric === 'hours') {
      const months = Math.min(60, Math.max(1, Math.floor(Number(this.params.get('months')) || 12)));
      const month = await this.monthly();
      const data = Array.from({ length: months }, (_, i) => {
        const ym = monthOf(i - months + 1);
        const month_name = new Date(`${ym}-01T00:00:00Z`).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
        const v = month(ym);
        return metric === 'sales' ? { month: ym, month_name, earnings: round2(v.earnings) } : { month: ym, month_name, hours: round2(v.hours) };
      });
      return json(metric === 'sales' ? { metric, currency: 'JPY', data } : { metric, unit: 'hours', data });
    }
    if (metric === 'projects') {
      const rows = (await this.active()).map((p) => ({ name: p.name, earnings: round2((p.minutes / 60) * p.hourly_rate) }));
      const total = rows.reduce((s, r) => s + r.earnings, 0);
      return json({ metric, currency: 'JPY', total: round2(total), data: rows.map((r) => ({ ...r, percentage: total > 0 ? round2((r.earnings / total) * 100) : 0 })) });
    }
    return json({ message: 'Invalid metric' }, 400);
  }
  async kpi() {
    const cur = (await this.monthly())(monthOf());
    const project_efficiency = (await this.active())
      .map((p) => ({ name: p.name, efficiency: p.minutes > 0 ? round2(p.hourly_rate) : 0 }))
      .sort((a, b) => b.efficiency - a.efficiency);
    return json({ kpi: { average_hourly_rate: cur.hours > 0 ? round2(cur.earnings / cur.hours) : 0, project_efficiency } });
  }
}

function groupBy(rows: Row[], key: (r: Row) => string) {
  const out: Record<string, Row[]> = {};
  for (const r of rows) (out[key(r)] ??= []).push(r);
  return out;
}
const parseInvoice = (row: Row): Row => ({ ...row, project_ids: JSON.parse(row.project_ids) });
const parseInspection = (row: Row): Row => ({ ...row, checklist: row.checklist ? JSON.parse(row.checklist) : null });

// ===== ルーティング =====
type Handler = (api: Api, arg: string) => Response | Promise<Response>;
const ROUTES: [string, RegExp, Handler][] = [
  ['GET', /^\/user$/, (a) => a.me()],
  ['PUT', /^\/user$/, (a) => a.updateProfile()],
  ['GET', /^\/projects$/, (a) => a.listProjects()],
  ['POST', /^\/projects$/, (a) => a.createProject()],
  ['GET', /^\/projects\/(\d+)$/, (a, id) => a.showProject(id)],
  ['PUT', /^\/projects\/(\d+)$/, (a, id) => a.updateProject(id)],
  ['DELETE', /^\/projects\/(\d+)$/, (a, id) => a.deleteProject(id)],
  ['GET', /^\/projects\/(\d+)\/summary$/, (a, id) => a.projectSummary(id)],
  ['GET', /^\/time-entries$/, (a) => a.listEntries()],
  ['POST', /^\/time-entries$/, (a) => a.createEntry()],
  ['GET', /^\/time-entries\/summary\/(\w+)$/, (a, p) => a.entrySummary(p)],
  ['GET', /^\/time-entries\/report\/(\d+)$/, (a, id) => a.projectReport(id)],
  ['GET', /^\/time-entries\/(\d+)$/, (a, id) => a.showEntry(id)],
  ['PUT', /^\/time-entries\/(\d+)$/, (a, id) => a.updateEntry(id)],
  ['DELETE', /^\/time-entries\/(\d+)$/, (a, id) => a.deleteEntry(id)],
  ['GET', /^\/invoices$/, (a) => a.listInvoices()],
  ['POST', /^\/invoices$/, (a) => a.createInvoice()],
  ['GET', /^\/invoices\/(\d+)$/, (a, id) => a.showInvoice(id)],
  ['PUT', /^\/invoices\/(\d+)$/, (a, id) => a.updateInvoice(id)],
  ['DELETE', /^\/invoices\/(\d+)$/, (a, id) => a.deleteInvoice(id)],
  ['GET', /^\/invoices\/(\d+)\/print$/, (a, id) => a.printInvoice(id)],
  ['POST', /^\/invoices\/(\d+)\/send$/, (a, id) => a.sendInvoice(id)],
  ['PUT', /^\/invoices\/(\d+)\/mark-paid$/, (a, id) => a.payInvoice(id)],
  ['GET', /^\/inspections$/, (a) => a.listInspections()],
  ['POST', /^\/inspections$/, (a) => a.createInspection()],
  ['GET', /^\/inspections\/(\d+)$/, (a, id) => a.showInspection(id)],
  ['PUT', /^\/inspections\/(\d+)$/, (a, id) => a.updateInspection(id)],
  ['DELETE', /^\/inspections\/(\d+)$/, (a, id) => a.deleteInspection(id)],
  ['POST', /^\/inspections\/(\d+)\/approve$/, (a, id) => a.approve(id)],
  ['POST', /^\/inspections\/(\d+)\/reject$/, (a, id) => a.reject(id)],
  ['POST', /^\/inspections\/(\d+)\/comments$/, (a, id) => a.addComment(id)],
  ['GET', /^\/dashboard\/summary$/, (a) => a.dashboardSummary()],
  ['GET', /^\/dashboard\/chart-data\/(\w+)$/, (a, m) => a.chartData(m)],
  ['GET', /^\/dashboard\/kpi$/, (a) => a.kpi()],
];

async function issueToken(env: Env, userId: number) {
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB.prepare('INSERT INTO tokens (hash, user_id, created_at) VALUES (?,?,?)').bind(await sha256(token), userId, now()).run();
  return token;
}
async function readJson(request: Request): Promise<Input> {
  const b = await request.json().catch(() => null);
  return b && typeof b === 'object' ? (b as Input) : {};
}

async function register(request: Request, env: Env) {
  const input = await readJson(request);
  const v = validate(input, {
    name: req(text(255)), email: req(text(255), email),
    password: req(text(200), (p) => (typeof p === 'string' && p.length < 8 ? 'must be at least 8 characters.' : null),
      (p, i) => (p !== i.password_confirmation ? 'confirmation does not match.' : null)),
    company_name: opt(text(255)), phone: opt(text(20)),
  });
  const address = v.email.toLowerCase();
  const taken = () => new HttpError(422, 'The email has already been taken.', { email: ['The email has already been taken.'] });
  if (await env.DB.prepare('SELECT 1 AS x FROM users WHERE email = ?').bind(address).first()) throw taken();
  const t = now();
  try {
    await env.DB.prepare('INSERT INTO users (name,email,password,company_name,phone,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
      .bind(v.name, address, await hashPassword(v.password), v.company_name ?? null, v.phone ?? null, t, t).run();
  } catch (e) {
    throw String(e).includes('UNIQUE') ? taken() : e;
  }
  const user = (await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(address).first())!;
  return json({ message: 'User registered successfully', user: publicUser(user), token: await issueToken(env, user.id) }, 201);
}

async function login(request: Request, env: Env) {
  const v = validate(await readJson(request), { email: req(text(255), email), password: req(text(200)) });
  const user = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(v.email.toLowerCase()).first();
  if (!user || !(await checkPassword(v.password, user.password))) return json({ message: 'Invalid credentials' }, 401);
  return json({ message: 'Login successful', user: publicUser(user), token: await issueToken(env, user.id) });
}

export async function handleApi(request: Request, env: Env): Promise<Response> {
  const path = new URL(request.url).pathname.replace(/^\/api/, '').replace(/\/+$/, '');
  const method = request.method === 'PATCH' ? 'PUT' : request.method;
  try {
    if (method === 'GET' && path === '/health') return json({ status: 'ok', timestamp: now(), api_version: '1.0' });
    if (method === 'POST' && path === '/auth/register') return await register(request, env);
    if (method === 'POST' && path === '/auth/login') return await login(request, env);

    const token = request.headers.get('Authorization')?.match(/^Bearer (\S+)$/)?.[1];
    const hash = token && (await sha256(token));
    const user = hash && (await env.DB.prepare('SELECT u.* FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.hash = ?').bind(hash).first());
    if (!user) return json({ message: 'Unauthenticated.' }, 401);
    if (method === 'POST' && path === '/auth/logout') {
      await env.DB.prepare('DELETE FROM tokens WHERE hash = ?').bind(hash).run();
      return json({ message: 'Logged out successfully' });
    }
    for (const [m, pattern, handler] of ROUTES) {
      const match = m === method && path.match(pattern);
      if (match) return await handler(new Api(env, request, user), match[1] ?? '');
    }
    return json({ message: 'Not found.' }, 404);
  } catch (e) {
    if (e instanceof HttpError) return json({ message: e.message, ...(e.errors && { errors: e.errors }) }, e.status);
    console.error(e);
    return json({ message: 'Server Error' }, 500);
  }
}
