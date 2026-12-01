import { useState } from 'react';
import { Wrench, CalendarClock, FileText, FileWarning, IdCard, ShieldAlert, ChevronDown, type LucideIcon } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useAuth } from '../auth';
import { useApi } from '../useApi';
import { FleetOverview } from '../components/FleetOverview';
import { useI18n, type MessageKey } from '../i18n';
import { AgendaBoard } from '../components/AgendaBoard';

// Every module of the first release is now live; future modules are listed here when announced.
const MODULES: Array<{ key: MessageKey; icon: LucideIcon; tone: string }> = [];

/** Vehicle documents expired or to renew within 30 days (the list per vehicle is in FleetOverview). */
function DocumentsToday() {
  const { t } = useI18n();
  const { data } = useApi<{ documents?: { expired: number; expiring: number } }>('/vehicles/summary');
  if (!data?.documents || data.documents.expired + data.documents.expiring === 0) return null;
  return (
    <div className={`doc-summary ${data.documents.expired ? 'doc-summary-danger' : ''}`} role="status">
      <FileWarning size={22} aria-hidden="true" />
      <div>
        <strong>{t('dashboard.documentsTitle')}</strong>
        <div className="small">
          {data.documents.expired > 0 && <span>{`${data.documents.expired} ${t('dashboard.documentsExpired')}`}</span>}
          {data.documents.expired > 0 && data.documents.expiring > 0 && ' · '}
          {data.documents.expiring > 0 && <span>{`${data.documents.expiring} ${t('dashboard.documentsExpiring')}`}</span>}
        </div>
      </div>
      <Link to="/vehicles?docs=alert" className="btn btn-small">
        {t('dashboard.seeFleet')}
      </Link>
    </div>
  );
}

function ReservationsToday() {
  const { t } = useI18n();
  const { data } = useApi<{ departures: number; returns: number; upcoming: number }>('/reservations/summary');
  if (!data) return null;
  const tiles = [
    { n: data.departures, label: t('dashboard.resDepartures'), to: '/reservations?view=departures_today', tone: 'tile-rented' },
    { n: data.returns, label: t('dashboard.resReturns'), to: '/reservations?view=returns_today', tone: 'tile-inspection_pending' },
    { n: data.upcoming, label: t('dashboard.resUpcoming'), to: '/reservations', tone: 'tile-available' },
  ];
  return (
    <div className="card fleet-today">
      <div className="card-head">
        <h2>
          <CalendarClock size={20} aria-hidden="true" /> {t('dashboard.resTitle')}
        </h2>
        <Link to="/reservations/new" className="btn btn-small btn-primary">
          {t('res.add')}
        </Link>
      </div>
      <ul className="fleet-tiles">
        {tiles.map((x) => (
          <li key={x.to}>
            <Link to={x.to} className={`fleet-tile ${x.tone}`}>
              <strong>{x.n}</strong>
              <span>{x.label}</span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ContractsToday() {
  const { t } = useI18n();
  const { data } = useApi<{ open: number; late: number; returnsToday: number; lateFeePending: number }>('/contracts/summary');
  if (!data) return null;
  const tiles = [
    { n: data.open, label: t('k.dashboardOpen'), to: '/contracts', tone: 'tile-rented' },
    { n: data.late, label: t('k.dashboardLate'), to: '/contracts?view=late', tone: 'tile-out_of_service' },
    { n: data.returnsToday, label: t('k.dashboardReturns'), to: '/contracts', tone: 'tile-inspection_pending' },
    ...(data.lateFeePending ? [{ n: data.lateFeePending, label: t('k.dashboardLateFee'), to: '/contracts?view=late_fee', tone: 'tile-maintenance' }] : []),
  ];
  return (
    <div className="card fleet-today">
      <div className="card-head">
        <h2>
          <FileText size={20} aria-hidden="true" /> {t('k.dashboardTitle')}
        </h2>
      </div>
      <ul className="fleet-tiles">
        {tiles.map((x) => (
          <li key={x.label}>
            <Link to={x.to} className={`fleet-tile ${x.tone}`}>
              <strong>{x.n}</strong>
              <span>{x.label}</span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Manager only: is what protects company data in place (persistent files, recent backup)? */
function DataSafety() {
  const { t, formatDateTime } = useI18n();
  const { data } = useApi<{
    storage: { warning: boolean; configured?: boolean; writable?: boolean };
    backup: {
      warning: boolean; last: { at: string; ok: boolean } | null; lastOkAt: string | null; overdueHours: number;
      offsite?: { warning: boolean; last: { at: string; ok: boolean } | null; lastOkAt: string | null };
      drill?: { warning: boolean; last: { at: string; ok: boolean } | null; lastOkAt: string | null; overdueDays: number };
    };
  }>('/system/status');
  const off = data?.backup.offsite;
  const drill = data?.backup.drill;
  if (!data || (!data.storage.warning && !data.backup.warning && !off?.warning && !drill?.warning)) return null;
  return (
    <details className="agenda-safety" role="alert">
      <summary><ShieldAlert size={21} aria-hidden="true"/><span>{t('safety.title')}</span><ChevronDown size={19} aria-hidden="true"/></summary>
      <ul>
        {data.storage.warning && <li>{t(data.storage.configured === true && data.storage.writable === false ? 'safety.storageUnwritable' : 'safety.storage')}</li>}
        {data.backup.warning && (
          <li>
            {data.backup.last === null
              ? t('safety.noBackup')
              : !data.backup.last.ok
                ? t('safety.backupFailed', { time: formatDateTime(data.backup.last.at) })
                : t('safety.backupOld', { time: formatDateTime(data.backup.last.at), h: String(data.backup.overdueHours) })}
          </li>
        )}
        {off?.warning && (
          <li>
            {off.last && !off.last.ok
              ? t('safety.offsiteFailed', { time: formatDateTime(off.last.at) })
              : off.lastOkAt
                ? t('safety.offsiteOld', { time: formatDateTime(off.lastOkAt) })
                : t('safety.noOffsite')}
          </li>
        )}
        {drill?.warning && (
          <li>
            {drill.last && !drill.last.ok
              ? t('safety.drillFailed', { time: formatDateTime(drill.last.at) })
              : drill.lastOkAt
                ? t('safety.drillOld', { time: formatDateTime(drill.lastOkAt), d: String(drill.overdueDays) })
                : t('safety.noDrill')}
          </li>
        )}
      </ul>
    </details>
  );
}

function MaintenanceToday() {
  const { t } = useI18n();
  const { data } = useApi<{ due: number; soon: number }>('/maintenance/summary');
  if (!data || data.due + data.soon === 0) return null;
  return (
    <Link to="/maintenance" className={`doc-summary ${data.due ? 'doc-summary-danger' : ''}`} role="status">
      <Wrench size={22} aria-hidden="true" />
      <div>
        <strong>{t('mt.title')}</strong>
        <div className="small">
          {data.due > 0 && `${data.due} ${t('dashboard.maintenanceDue')}`}
          {data.due > 0 && data.soon > 0 && ' · '}
          {data.soon > 0 && `${data.soon} ${t('dashboard.maintenanceSoon')}`}
        </div>
      </div>
    </Link>
  );
}

function CustomersToday() {
  const { t } = useI18n();
  const { can } = useAuth();
  const { data } = useApi<{ total: number; blocked: number; pendingDocuments: number }>('/customers/summary');
  if (!data) return null;
  return (
    <div className="card">
      <div className="card-head">
        <div>
          <h2>{t('dashboard.customersTitle')}</h2>
          <p className="muted small">{t('dashboard.customersCount', { n: String(data.total) })}</p>
        </div>
        <Link to="/customers" className="btn btn-small">
          {t('dashboard.seeCustomers')}
        </Link>
      </div>
      {data.pendingDocuments > 0 && (
        <Link to="/customers?filter=pending_documents" className="doc-summary" role="status">
          <IdCard size={22} aria-hidden="true" />
          <div>
            <strong>{t('dashboard.customersPending', { n: String(data.pendingDocuments) })}</strong>
            {!can('customers.verify') && <div className="small">{t('customers.docs.hint')}</div>}
          </div>
        </Link>
      )}
    </div>
  );
}

export function DashboardPage() {
  const { me, can } = useAuth();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const { t, formatDateTime } = useI18n();
  return (
    <section className="dashboard-agenda-shell">
      {/* Critical safety warnings stay visible at the top, but long instructions are expandable. */}
      {can('company_settings.update') && <DataSafety />}
      <AgendaBoard />
      <details className="agenda-secondary" onToggle={e => setDetailsOpen(e.currentTarget.open)}>
        <summary>{t('agenda.moreDetails')} <ChevronDown size={20} aria-hidden="true" /></summary>
        {detailsOpen && <div>
          {can('vehicles.read') && <FleetOverview />}
          {can('vehicles.read') && <DocumentsToday />}
          {can('vehicles.read') && <MaintenanceToday />}
          {can('contracts.read') && <ContractsToday />}
          {can('reservations.read') && <ReservationsToday />}
          {can('customers.read') && <CustomersToday />}
          {MODULES.length > 0 && (
            <ul className="module-grid">
              {MODULES.map(({ key, icon: Icon, tone }) => (
                <li key={key} className="module-card" aria-disabled="true">
                  <span className={`module-icon tone-${tone}`} aria-hidden="true"><Icon size={24} /></span>
                  <span className="module-label">{t(key)}</span>
                  <span className="chip">{t('common.soon')}</span>
                </li>
              ))}
            </ul>
          )}
        </div>}
      </details>
      {me?.session?.expiresAt && (
        <p className="muted small">{t('dashboard.session', { time: formatDateTime(me.session.expiresAt) })}</p>
      )}
    </section>
  );
}
