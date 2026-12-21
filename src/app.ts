import { DB } from './db.js';
import type { Config } from './config.js';
import { EventBus } from './events.js';
import { Logger } from './logger.js';
import { AccountService } from './services/accounts.js';
import { AlertService } from './services/alerts.js';
import { AnalyticsService } from './services/analytics.js';
import { AuditService } from './services/audit.js';
import { CatalogService } from './services/catalog.js';
import { PlatformService } from './services/platform.js';
import { ReliabilityService } from './services/reliability.js';
import { ResponseService } from './services/response.js';
import { SignalService } from './services/signals.js';
import { IncidentService } from './services/incidents.js';
import { MonitorService } from './services/monitors.js';
import { Notifier } from './services/notifier.js';
import { OnCallService } from './services/oncall.js';
import { RetentionService } from './services/retention.js';
import { Scheduler } from './services/scheduler.js';
import { StatusPageService } from './services/statuspages.js';
import { TransferService } from './services/transfer.js';

/** Composition root: wires every service together around a single database and event bus. */
export class App {
  db: DB;
  bus = new EventBus();
  log: Logger;
  audit: AuditService;
  accounts: AccountService;
  monitors: MonitorService;
  notifier: Notifier;
  oncall: OnCallService;
  alerts: AlertService;
  incidents: IncidentService;
  analytics: AnalyticsService;
  statusPages: StatusPageService;
  retention: RetentionService;
  transfer: TransferService;
  scheduler: Scheduler;
  catalog: CatalogService;
  signals: SignalService;
  response: ResponseService;
  reliability: ReliabilityService;
  platform: PlatformService;

  constructor(public config: Config) {
    this.log = new Logger(config.logLevel);
    this.db = new DB(config.dbPath);
    this.audit = new AuditService(this);
    this.accounts = new AccountService(this);
    this.monitors = new MonitorService(this);
    this.notifier = new Notifier(this);
    this.oncall = new OnCallService(this);
    this.incidents = new IncidentService(this);
    this.alerts = new AlertService(this);
    this.analytics = new AnalyticsService(this);
    this.statusPages = new StatusPageService(this);
    this.retention = new RetentionService(this);
    this.transfer = new TransferService(this);
    this.catalog = new CatalogService(this);
    this.signals = new SignalService(this);
    this.response = new ResponseService(this);
    this.reliability = new ReliabilityService(this);
    this.platform = new PlatformService(this);
    this.scheduler = new Scheduler(this);
  }

  async close() {
    await this.scheduler.stop();
    this.db.close();
  }
}
