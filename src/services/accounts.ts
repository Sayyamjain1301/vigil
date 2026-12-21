import type { App } from '../app.js';
import { badRequest, conflict, forbidden, HttpError, notFound, unauthorized } from '../errors.js';
import { hashPassword, newId, now, parseJson, randomKey, sha256, signJwt, slugify, verifyPassword } from '../util.js';

export type Role = 'viewer' | 'member' | 'admin' | 'owner';
export const ROLE_RANK: Record<Role, number> = { viewer: 1, member: 2, admin: 3, owner: 4 };
export type Scope = 'read' | 'write' | 'admin';

export class AccountService {
  constructor(private app: App) {}
  private get db() { return this.app.db; }

  private uniqueSlug(name: string): string {
    const base = slugify(name);
    let slug = base;
    for (let i = 2; this.db.get('SELECT 1 FROM orgs WHERE slug = ?', slug); i++) slug = `${base}-${i}`;
    return slug;
  }

  issueToken(user: { id: string; token_version: number }) {
    return signJwt({ sub: user.id, tv: user.token_version }, this.app.config.jwtSecret, this.app.config.jwtTtlS);
  }

  async register(input: { email: string; name: string; password: string; orgName?: string }) {
    const email = input.email.toLowerCase();
    if (this.db.get('SELECT 1 FROM users WHERE email = ?', email)) throw conflict('An account with this email already exists');
    const password_hash = await hashPassword(input.password);
    const userId = newId('usr');
    const orgId = newId('org');
    const t = now();
    this.db.tx(() => {
      this.db.run('INSERT INTO users (id,email,name,password_hash,created_at) VALUES (?,?,?,?,?)', userId, email, input.name, password_hash, t);
      this.db.run('INSERT INTO orgs (id,name,slug,created_at) VALUES (?,?,?,?)', orgId, input.orgName ?? `${input.name}'s team`, this.uniqueSlug(input.orgName ?? input.name), t);
      this.db.run('INSERT INTO memberships (org_id,user_id,role,created_at) VALUES (?,?,?,?)', orgId, userId, 'owner', t);
    });
    this.app.audit.record(orgId, userId, 'user.register', 'user', userId);
    return { token: this.issueToken({ id: userId, token_version: 0 }), user: this.publicUser(this.getUser(userId)!), orgId };
  }

  async login(email: string, password: string) {
    const u = this.db.get('SELECT * FROM users WHERE email = ?', email.toLowerCase());
    if (!u) {
      await hashPassword(password); // equalise timing
      throw unauthorized('Invalid email or password');
    }
    if (u.locked_until && u.locked_until > now()) {
      throw new HttpError(423, 'account_locked', 'Account temporarily locked after repeated failed logins');
    }
    if (!(await verifyPassword(password, u.password_hash))) {
      const attempts = u.failed_attempts + 1;
      const lock = attempts >= this.app.config.lockoutThreshold ? now() + this.app.config.lockoutMinutes * 60_000 : null;
      this.db.run('UPDATE users SET failed_attempts = ?, locked_until = ? WHERE id = ?', lock ? 0 : attempts, lock, u.id);
      throw unauthorized('Invalid email or password');
    }
    this.db.run('UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id = ?', u.id);
    return { token: this.issueToken(u as any), user: this.publicUser(u) };
  }

  getUser(id: string) { return this.db.get('SELECT * FROM users WHERE id = ?', id); }
  publicUser(u: any) { return { id: u.id, email: u.email, name: u.name, createdAt: u.created_at }; }

  updateProfile(userId: string, name: string) {
    this.db.run('UPDATE users SET name = ? WHERE id = ?', name, userId);
    return this.publicUser(this.getUser(userId));
  }

  async changePassword(userId: string, current: string, next: string) {
    const u = this.getUser(userId)!;
    if (!(await verifyPassword(current, u.password_hash))) throw unauthorized('Current password is incorrect');
    this.db.run('UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?', await hashPassword(next), userId);
    return { token: this.issueToken({ id: userId, token_version: u.token_version + 1 }) };
  }

  /** Invalidate every JWT previously issued to this user. */
  logoutEverywhere(userId: string) {
    this.db.run('UPDATE users SET token_version = token_version + 1 WHERE id = ?', userId);
  }

  // ---- organisations & membership -------------------------------------------------
  listOrgs(userId: string) {
    return this.db.all(
      'SELECT o.id, o.name, o.slug, m.role FROM orgs o JOIN memberships m ON m.org_id = o.id WHERE m.user_id = ? ORDER BY o.created_at', userId,
    );
  }
  createOrg(userId: string, name: string) {
    const id = newId('org');
    this.db.tx(() => {
      this.db.run('INSERT INTO orgs (id,name,slug,created_at) VALUES (?,?,?,?)', id, name, this.uniqueSlug(name), now());
      this.db.run('INSERT INTO memberships (org_id,user_id,role,created_at) VALUES (?,?,?,?)', id, userId, 'owner', now());
    });
    this.app.audit.record(id, userId, 'org.create', 'org', id);
    return this.getOrg(id);
  }
  getOrg(id: string) {
    const o = this.db.get('SELECT id,name,slug,created_at FROM orgs WHERE id = ?', id);
    if (!o) throw notFound('Organisation');
    return o;
  }
  renameOrg(id: string, name: string) {
    this.db.run('UPDATE orgs SET name = ? WHERE id = ?', name, id);
    return this.getOrg(id);
  }
  deleteOrg(id: string) { this.db.run('DELETE FROM orgs WHERE id = ?', id); }
  listMembers(orgId: string) {
    return this.db.all(
      'SELECT u.id, u.email, u.name, m.role, m.created_at AS joinedAt FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? ORDER BY m.created_at', orgId,
    );
  }
  roleOf(orgId: string, userId: string): Role | null {
    return (this.db.get('SELECT role FROM memberships WHERE org_id = ? AND user_id = ?', orgId, userId)?.role as Role) ?? null;
  }
  addMember(orgId: string, email: string, role: Role) {
    const u = this.db.get('SELECT id FROM users WHERE email = ?', email.toLowerCase());
    if (!u) throw notFound('User (they must register first)');
    if (this.roleOf(orgId, u.id)) throw conflict('User is already a member');
    this.db.run('INSERT INTO memberships (org_id,user_id,role,created_at) VALUES (?,?,?,?)', orgId, u.id, role, now());
    return { userId: u.id, role };
  }
  private ownerCount(orgId: string) {
    return this.db.get('SELECT COUNT(*) AS n FROM memberships WHERE org_id = ? AND role = ?', orgId, 'owner')!.n as number;
  }
  setMemberRole(orgId: string, userId: string, role: Role, actorRole: Role) {
    const cur = this.roleOf(orgId, userId);
    if (!cur) throw notFound('Member');
    if ((role === 'owner' || cur === 'owner') && actorRole !== 'owner') throw forbidden('Only an owner can change owner roles');
    if (cur === 'owner' && role !== 'owner' && this.ownerCount(orgId) <= 1) throw badRequest('An organisation must keep at least one owner');
    this.db.run('UPDATE memberships SET role = ? WHERE org_id = ? AND user_id = ?', role, orgId, userId);
  }
  removeMember(orgId: string, userId: string, actorRole: Role) {
    const cur = this.roleOf(orgId, userId);
    if (!cur) throw notFound('Member');
    if (cur === 'owner' && actorRole !== 'owner') throw forbidden('Only an owner can remove an owner');
    if (cur === 'owner' && this.ownerCount(orgId) <= 1) throw badRequest('An organisation must keep at least one owner');
    this.db.run('DELETE FROM memberships WHERE org_id = ? AND user_id = ?', orgId, userId);
  }

  // ---- API keys -------------------------------------------------------------------
  createApiKey(orgId: string, name: string, scopes: Scope[], createdBy: string, expiresInDays?: number) {
    const secret = `vgl_${randomKey()}`;
    const id = newId('key');
    const expires = expiresInDays ? now() + expiresInDays * 86_400_000 : null;
    this.db.run(
      'INSERT INTO api_keys (id,org_id,name,prefix,key_hash,scopes,created_by,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?)',
      id, orgId, name, secret.slice(0, 10), sha256(secret), JSON.stringify(scopes), createdBy, now(), expires,
    );
    return { id, name, scopes, key: secret, expiresAt: expires };
  }
  listApiKeys(orgId: string) {
    return this.db.all('SELECT * FROM api_keys WHERE org_id = ? ORDER BY created_at DESC', orgId).map((k) => ({
      id: k.id, name: k.name, prefix: k.prefix, scopes: parseJson(k.scopes, []), createdAt: k.created_at,
      lastUsedAt: k.last_used_at, expiresAt: k.expires_at, revoked: !!k.revoked_at,
    }));
  }
  revokeApiKey(orgId: string, id: string) {
    if (!this.db.run('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND org_id = ? AND revoked_at IS NULL', now(), id, orgId).changes) throw notFound('API key');
  }
  authenticateKey(secret: string) {
    const k = this.db.get('SELECT * FROM api_keys WHERE key_hash = ?', sha256(secret));
    if (!k || k.revoked_at || (k.expires_at && k.expires_at < now())) return null;
    if (!k.last_used_at || now() - k.last_used_at > 60_000) this.db.run('UPDATE api_keys SET last_used_at = ? WHERE id = ?', now(), k.id);
    return { id: k.id as string, orgId: k.org_id as string, scopes: parseJson<Scope[]>(k.scopes, []) };
  }
}
