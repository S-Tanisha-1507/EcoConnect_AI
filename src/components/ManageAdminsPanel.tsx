import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  History,
  Loader2,
  Search,
  ShieldAlert,
  ShieldCheck,
  ShieldMinus,
  ShieldPlus,
  Users,
  X,
} from 'lucide-react';
import {
  collection,
  doc,
  getDoc,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  writeBatch,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../firebase';
import {
  BOOTSTRAP_ADMIN_EMAIL,
  clampStr,
  formatFirestoreDate,
} from '../lib/constants';
import type {
  AdminActivityLog,
  AdminAuditAction,
  AdminMarker,
  AdminMetaState,
  UserProfile,
  UserRole,
} from '../types';
import { useAuth } from './AuthContext';

interface ManageAdminsPanelProps {
  users: UserProfile[];
  initialSearch?: string;
  onRefreshUsers: () => Promise<void>;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
}

type ConfirmAction =
  | { type: 'promote'; target: UserProfile }
  | { type: 'revoke'; target: UserProfile; marker?: AdminMarker }
  | null;

const ROLE_ORDER: UserRole[] = ['citizen', 'collector', 'recycler', 'admin'];

const ACTION_BADGES: Record<AdminAuditAction, { label: string; className: string }> = {
  admin_promoted: {
    label: 'Promoted to Admin',
    className: 'bg-[#E6F4EE] text-[#065F46] border-[#B6DFCD]',
  },
  admin_revoked: {
    label: 'Revoked Admin',
    className: 'bg-[#FEE2E2] text-[#991B1B] border-[#FCA5A5]',
  },
  roles_updated: {
    label: 'Roles Updated',
    className: 'bg-[#EFF6FF]/60 text-[#1E40AF] border-[#BFDBFE]',
  },
  role_request_approved: {
    label: 'Request Approved',
    className: 'bg-[#E6F4EE] text-[#065F46] border-[#B6DFCD]',
  },
  role_request_declined: {
    label: 'Request Declined',
    className: 'bg-[#FEF3C7] text-[#92400E] border-[#FCD34D]',
  },
};

function formatAuditTimestamp(value: { toDate?: () => Date } | undefined): string {
  if (!value || typeof value.toDate !== 'function') return 'Just now';
  try {
    return value.toDate().toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return 'Recent';
  }
}

export function ManageAdminsPanel({
  users,
  initialSearch = '',
  onRefreshUsers,
  onNotice,
  onError,
}: ManageAdminsPanelProps) {
  const { user, profile, isAdmin } = useAuth();
  const [adminMarkers, setAdminMarkers] = useState<AdminMarker[]>([]);
  const [adminMeta, setAdminMeta] = useState<AdminMetaState | null>(null);
  const [activityLogs, setActivityLogs] = useState<AdminActivityLog[]>([]);
  const [searchTerm, setSearchTerm] = useState(initialSearch);
  const [roleFilter, setRoleFilter] = useState<'all' | 'admins' | 'non_admins'>('all');
  const [confirmAction, setConfirmAction] = useState<ConfirmAction>(null);
  const [submitting, setSubmitting] = useState(false);
  const [copiedUid, setCopiedUid] = useState<string | null>(null);

  useEffect(() => {
    setSearchTerm(initialSearch);
    if (initialSearch) {
      setRoleFilter('all');
    }
  }, [initialSearch]);

  useEffect(() => {
    if (!user || !isAdmin) return;

    const unsubAdmins = onSnapshot(
      query(collection(db, 'admins'), limit(100)),
      (snap) => {
        const list = snap.docs.map((d) => ({
          uid: d.id,
          ...(d.data() as Omit<AdminMarker, 'uid'>),
        }));
        setAdminMarkers(list);
      },
      (err) => {
        handleFirestoreError(err, OperationType.LIST, 'admins');
      },
    );

    const unsubMeta = onSnapshot(
      doc(db, 'admin_meta', 'state'),
      (snap) => {
        setAdminMeta(snap.exists() ? (snap.data() as AdminMetaState) : null);
      },
      () => {
        setAdminMeta(null);
      },
    );

    const unsubLogs = onSnapshot(
      query(collection(db, 'admin_activity_logs'), limit(50)),
      (snap) => {
        const rows = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<AdminActivityLog, 'id'>),
        }));
        rows.sort((a, b) => (b.createdAt?.toMillis?.() ?? 0) - (a.createdAt?.toMillis?.() ?? 0));
        setActivityLogs(rows);
      },
      (err) => {
        handleFirestoreError(err, OperationType.LIST, 'admin_activity_logs');
      },
    );

    return () => {
      unsubAdmins();
      unsubMeta();
      unsubLogs();
    };
  }, [user?.uid, isAdmin]);

  useEffect(() => {
    if (!confirmAction) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        setConfirmAction(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [confirmAction, submitting]);

  const markerByUid = useMemo(() => {
    const map = new Map<string, AdminMarker>();
    for (const m of adminMarkers) {
      map.set(m.uid, m);
    }
    return map;
  }, [adminMarkers]);

  const isBootstrapAccount = (u: { uid?: string; email?: string | null }) =>
    (Boolean(u.email) && u.email!.toLowerCase() === BOOTSTRAP_ADMIN_EMAIL.toLowerCase()) ||
    (Boolean(u.uid) &&
      u.uid === user?.uid &&
      Boolean(user?.emailVerified) &&
      user?.email?.toLowerCase() === BOOTSTRAP_ADMIN_EMAIL.toLowerCase());

  const isUserAdmin = (u: UserProfile) => markerByUid.has(u.uid) || isBootstrapAccount(u);

  const adminAccounts = useMemo(() => {
    const map = new Map<string, { profile: UserProfile; marker?: AdminMarker }>();

    for (const u of users) {
      if (markerByUid.has(u.uid) || isBootstrapAccount(u)) {
        map.set(u.uid, { profile: u, marker: markerByUid.get(u.uid) });
      }
    }

    // Ensure markers without a loaded profile row still appear in the admin list
    for (const m of adminMarkers) {
      if (!map.has(m.uid)) {
        map.set(m.uid, {
          profile: {
            uid: m.uid,
            email: m.email || '',
            displayName: m.displayName || 'Administrator',
            role: 'admin',
            authorizedRoles: ['citizen', 'admin'],
            language: 'en',
            neighborhood: '',
          },
          marker: m,
        });
      }
    }

    return Array.from(map.values()).sort((a, b) => {
      const aPrimary = isBootstrapAccount(a.profile) ? 0 : 1;
      const bPrimary = isBootstrapAccount(b.profile) ? 0 : 1;
      if (aPrimary !== bPrimary) return aPrimary - bPrimary;
      return a.profile.displayName.localeCompare(b.profile.displayName);
    });
  }, [users, adminMarkers, markerByUid]);

  const totalAdminCount = adminAccounts.length;

  const filteredUsers = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return users.filter((u) => {
      const userIsAdmin = isUserAdmin(u);
      if (roleFilter === 'admins' && !userIsAdmin) return false;
      if (roleFilter === 'non_admins' && userIsAdmin) return false;
      if (!q) return true;
      return (
        u.displayName.toLowerCase().includes(q) ||
        (u.email || '').toLowerCase().includes(q) ||
        u.uid.toLowerCase().includes(q)
      );
    });
  }, [users, searchTerm, roleFilter, markerByUid]);

  const handleCopyUid = async (uid: string) => {
    try {
      await navigator.clipboard.writeText(uid);
      setCopiedUid(uid);
      window.setTimeout(() => setCopiedUid((prev) => (prev === uid ? null : prev)), 1500);
    } catch {
      // Clipboard API unavailable in some frames
    }
  };

  const getEffectiveRoles = (u: UserProfile): UserRole[] => {
    const allowed = new Set<UserRole>(['citizen']);
    if (Array.isArray(u.authorizedRoles) && u.authorizedRoles.length > 0) {
      for (const r of u.authorizedRoles) {
        if (r === 'citizen' || r === 'collector' || r === 'recycler' || r === 'admin') {
          allowed.add(r);
        }
      }
    } else if (u.role === 'collector' || u.role === 'recycler' || u.role === 'admin') {
      allowed.add(u.role);
    }
    return ROLE_ORDER.filter((r) => allowed.has(r));
  };

  const executeConfirmAction = async () => {
    if (!confirmAction || !user || !isAdmin) return;

    const target = confirmAction.target;
    const actorName = clampStr(profile?.displayName || user.displayName || 'Administrator', 100);
    const actorEmail = clampStr((user.email || profile?.email || '').toLowerCase(), 254);
    const targetName = clampStr(target.displayName || 'Community Member', 100);
    const targetEmail = clampStr((target.email || '').toLowerCase(), 254);

    setSubmitting(true);
    onError('');

    try {
      const metaRef = doc(db, 'admin_meta', 'state');
      const metaSnap = await getDoc(metaRef);
      const batch = writeBatch(db);
      const logRef = doc(collection(db, 'admin_activity_logs'));
      const notifRef = doc(collection(db, 'notifications'));
      const targetUserRef = doc(db, 'users', target.uid);
      const targetAdminRef = doc(db, 'admins', target.uid);

      if (confirmAction.type === 'promote') {
        if (isUserAdmin(target)) {
          onError(`${targetName} already has administrator privileges.`);
          setConfirmAction(null);
          return;
        }

        const currentRoles = getEffectiveRoles(target);
        const nextAuthorized = ROLE_ORDER.filter(
          (r) => r === 'citizen' || r === 'admin' || currentRoles.includes(r),
        );

        const nextAdminCount = metaSnap.exists()
          ? Number((metaSnap.data() as AdminMetaState).adminCount || totalAdminCount) + 1
          : Math.max(totalAdminCount, 1) + 1;

        batch.set(targetAdminRef, {
          uid: target.uid,
          email: targetEmail,
          displayName: targetName,
          grantedByUid: user.uid,
          grantedByName: actorName,
          grantedAt: serverTimestamp(),
        });

        batch.update(targetUserRef, {
          authorizedRoles: nextAuthorized,
          updatedAt: serverTimestamp(),
        });

        batch.set(logRef, {
          action: 'admin_promoted' satisfies AdminAuditAction,
          actorUid: user.uid,
          actorName,
          actorEmail,
          targetUid: target.uid,
          targetName,
          targetEmail,
          details: clampStr(
            `Granted Administrator privileges (${nextAuthorized.join(', ')}).`,
            400,
          ),
          createdAt: serverTimestamp(),
        });

        if (metaSnap.exists()) {
          batch.update(metaRef, {
            adminCount: nextAdminCount,
            lastLogId: logRef.id,
            updatedByUid: user.uid,
            updatedAt: serverTimestamp(),
          });
        } else {
          batch.set(metaRef, {
            adminCount: nextAdminCount,
            lastLogId: logRef.id,
            updatedByUid: user.uid,
            updatedAt: serverTimestamp(),
          });
        }

        batch.set(notifRef, {
          recipientUid: target.uid,
          type: 'admin_promoted',
          title: 'Administrator access granted',
          message: clampStr(
            `${actorName} promoted your EcoConnect AI account to Administrator. You can now switch to the Admin Dashboard from Switch Role.`,
            400,
          ),
          actorUid: user.uid,
          actorName,
          read: false,
          createdAt: serverTimestamp(),
        });

        await batch.commit();
        onNotice(
          `${targetName} has been promoted to Administrator. They now have immediate access to the Admin Dashboard and received a notification.`,
        );
      } else {
        if (isBootstrapAccount(target)) {
          onError('The primary bootstrap administrator account cannot be revoked here.');
          setConfirmAction(null);
          return;
        }
        const currentStoredCount = metaSnap.exists()
          ? Number((metaSnap.data() as AdminMetaState).adminCount || totalAdminCount)
          : totalAdminCount;
        if (currentStoredCount <= 1 || totalAdminCount <= 1) {
          onError(
            'Cannot revoke administrator access because at least one authorized administrator must remain in EcoConnect AI.',
          );
          setConfirmAction(null);
          return;
        }

        const currentRoles = getEffectiveRoles(target);
        const nextAuthorized = ROLE_ORDER.filter(
          (r) => r === 'citizen' || (r !== 'admin' && currentRoles.includes(r)),
        );
        const nextActiveRole: UserRole =
          target.role === 'admin' || !nextAuthorized.includes(target.role)
            ? 'citizen'
            : target.role;

        const nextAdminCount = Math.max(currentStoredCount - 1, 1);

        batch.delete(targetAdminRef);

        batch.update(targetUserRef, {
          authorizedRoles: nextAuthorized,
          role: nextActiveRole,
          updatedAt: serverTimestamp(),
        });

        batch.set(logRef, {
          action: 'admin_revoked' satisfies AdminAuditAction,
          actorUid: user.uid,
          actorName,
          actorEmail,
          targetUid: target.uid,
          targetName,
          targetEmail,
          details: clampStr(
            target.uid === user.uid
              ? `Self-revoked Administrator privileges. Remaining roles: ${nextAuthorized.join(', ')}.`
              : `Revoked Administrator privileges. Remaining roles: ${nextAuthorized.join(', ')}.`,
            400,
          ),
          createdAt: serverTimestamp(),
        });

        if (metaSnap.exists()) {
          batch.update(metaRef, {
            adminCount: nextAdminCount,
            lastLogId: logRef.id,
            updatedByUid: user.uid,
            updatedAt: serverTimestamp(),
          });
        } else {
          batch.set(metaRef, {
            adminCount: nextAdminCount,
            lastLogId: logRef.id,
            updatedByUid: user.uid,
            updatedAt: serverTimestamp(),
          });
        }

        batch.set(notifRef, {
          recipientUid: target.uid,
          type: 'admin_revoked',
          title: 'Administrator access revoked',
          message: clampStr(
            `${actorName} removed Administrator privileges from your EcoConnect AI account. Your remaining authorized roles are preserved.`,
            400,
          ),
          actorUid: user.uid,
          actorName,
          read: false,
          createdAt: serverTimestamp(),
        });

        await batch.commit();
        onNotice(
          target.uid === user.uid
            ? 'Your administrator privileges have been revoked.'
            : `Revoked Administrator privileges for ${targetName}.`,
        );
      }

      setConfirmAction(null);
      await onRefreshUsers();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Role update failed.';
      if (message.toLowerCase().includes('permission')) {
        onError(
          'Permission denied by security rules. Confirm you are a verified administrator and that at least one administrator remains.',
        );
      } else {
        onError(message);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* KPI strip */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-white border border-[#DCE4DE] rounded-xl p-4 flex items-center gap-3.5">
          <div className="w-10 h-10 rounded-lg bg-[#E6F4EE] text-[#14532D] flex items-center justify-center shrink-0">
            <Users className="w-5 h-5" aria-hidden="true" />
          </div>
          <div>
            <p className="text-xs font-medium text-[#4A5D52]">Registered Accounts</p>
            <p className="text-2xl font-bold text-[#132219] tabular-nums">{users.length}</p>
          </div>
        </div>
        <div className="bg-white border border-[#DCE4DE] rounded-xl p-4 flex items-center gap-3.5">
          <div className="w-10 h-10 rounded-lg bg-[#E6F4EE] text-[#14532D] flex items-center justify-center shrink-0">
            <ShieldCheck className="w-5 h-5" aria-hidden="true" />
          </div>
          <div>
            <p className="text-xs font-medium text-[#4A5D52]">Authorized Administrators</p>
            <p className="text-2xl font-bold text-[#14532D] tabular-nums">
              {adminMeta?.adminCount ? Math.max(totalAdminCount, adminMeta.adminCount) : totalAdminCount}
            </p>
          </div>
        </div>
        <div className="bg-white border border-[#DCE4DE] rounded-xl p-4 flex items-center gap-3.5">
          <div className="w-10 h-10 rounded-lg bg-[#E6F4EE] text-[#14532D] flex items-center justify-center shrink-0">
            <History className="w-5 h-5" aria-hidden="true" />
          </div>
          <div>
            <p className="text-xs font-medium text-[#4A5D52]">Audit Log Events</p>
            <p className="text-2xl font-bold text-[#132219] tabular-nums">{activityLogs.length}</p>
          </div>
        </div>
      </div>

      {/* Existing Administrators */}
      <section className="bg-white border border-[#DCE4DE] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#DCE4DE] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div>
            <h2 className="text-sm font-bold text-[#132219]">Existing Administrators</h2>
            <p className="text-xs text-[#4A5D52] mt-0.5">
              Every authorized administrator shares equal administrative permissions. At least one administrator must always remain active.
            </p>
          </div>
          <span className="inline-flex items-center px-2.5 py-1 text-[11px] font-semibold bg-[#E6F4EE] text-[#14532D] border border-[#B6DFCD] rounded-md whitespace-nowrap self-start sm:self-auto">
            {totalAdminCount} Active
          </span>
        </div>

        <div className="divide-y divide-[#DCE4DE]">
          {adminAccounts.length === 0 ? (
            <div className="p-8 text-center text-sm text-[#4A5D52]">
              No administrator records loaded yet.
            </div>
          ) : (
            adminAccounts.map(({ profile: adminUser, marker }) => {
              const isSelf = adminUser.uid === user?.uid;
              const isPrimary = isBootstrapAccount(adminUser);
              const isLastAdmin = totalAdminCount <= 1;
              const revokeBlocked = isPrimary || isLastAdmin;

              return (
                <div
                  key={adminUser.uid}
                  className="px-6 py-4 flex flex-col md:flex-row md:items-center justify-between gap-4"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-sm font-bold text-[#132219] truncate">
                        {adminUser.displayName}
                      </p>
                      <span className="inline-flex items-center px-2 py-0.5 text-[10px] font-semibold bg-[#14532D] text-white rounded-md">
                        Admin
                      </span>
                      {isPrimary && (
                        <span className="inline-flex items-center px-2 py-0.5 text-[10px] font-semibold bg-[#FEF3C7] text-[#92400E] border border-[#FCD34D] rounded-md">
                          Primary Admin
                        </span>
                      )}
                      {isSelf && (
                        <span className="inline-flex items-center px-2 py-0.5 text-[10px] font-semibold bg-[#E6F4EE] text-[#14532D] border border-[#B6DFCD] rounded-md">
                          You
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-[#4A5D52] break-all">
                      {adminUser.email || marker?.email || 'Email not yet synced'}
                    </p>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[#7B8E82]">
                      <button
                        type="button"
                        onClick={() => void handleCopyUid(adminUser.uid)}
                        className="inline-flex items-center gap-1 font-mono hover:text-[#14532D] cursor-pointer"
                        title="Copy User ID"
                      >
                        <span>ID: {adminUser.uid.slice(0, 12)}…</span>
                        {copiedUid === adminUser.uid ? (
                          <Check className="w-3 h-3 text-[#065F46]" />
                        ) : (
                          <Copy className="w-3 h-3" />
                        )}
                      </button>
                      {marker?.grantedByName && (
                        <span>
                          Granted by {marker.grantedByName} · {formatFirestoreDate(marker.grantedAt)}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="shrink-0">
                    {revokeBlocked ? (
                      <span
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#4A5D52] bg-[#EDF2EE] border border-[#DCE4DE] rounded-lg"
                        title={
                          isPrimary
                            ? 'Primary recovery administrator is protected.'
                            : 'At least one administrator must remain.'
                        }
                      >
                        <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                        {isPrimary ? 'Protected' : 'Last Admin'}
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() =>
                          setConfirmAction({ type: 'revoke', target: adminUser, marker })
                        }
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-[#991B1B] bg-[#FEE2E2] border border-[#FCA5A5] hover:bg-[#FEE2E2]/80 rounded-lg cursor-pointer"
                      >
                        <ShieldMinus className="w-3.5 h-3.5 shrink-0" />
                        {isSelf ? 'Step Down' : 'Revoke Admin'}
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* Search & Promote Users */}
      <section className="bg-white border border-[#DCE4DE] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#DCE4DE] space-y-3">
          <div>
            <h2 className="text-sm font-bold text-[#132219]">Manage Administrators & Registered Users</h2>
            <p className="text-xs text-[#4A5D52] mt-0.5">
              Search registered accounts by name, email address, or user ID to promote eligible accounts or revoke administrator privileges.
            </p>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
            <div className="md:col-span-8 relative">
              <Search className="w-4 h-4 text-[#7B8E82] absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Search by name, email, or user ID..."
                aria-label="Search registered users by name, email, or user ID"
                className="w-full pl-9 pr-3.5 py-2 text-sm bg-[#F6F8F6] border border-[#DCE4DE] rounded-lg"
              />
            </div>
            <div className="md:col-span-4">
              <select
                aria-label="Filter users by admin status"
                value={roleFilter}
                onChange={(e) => setRoleFilter(e.target.value as 'all' | 'admins' | 'non_admins')}
                className="w-full px-3 py-2 text-sm bg-[#F6F8F6] border border-[#DCE4DE] rounded-lg"
              >
                <option value="all">All accounts ({users.length})</option>
                <option value="admins">Administrators only</option>
                <option value="non_admins">Non-administrators</option>
              </select>
            </div>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-[#F6F8F6] text-xs font-semibold text-[#4A5D52] border-b border-[#DCE4DE]">
              <tr>
                <th className="px-6 py-3">Account</th>
                <th className="px-6 py-3">User ID</th>
                <th className="px-6 py-3">Current Roles</th>
                <th className="px-6 py-3 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#DCE4DE]">
              {filteredUsers.length === 0 ? (
                <tr>
                  <td colSpan={4} className="px-6 py-8 text-center text-sm text-[#4A5D52]">
                    No registered accounts match your search.
                  </td>
                </tr>
              ) : (
                filteredUsers.map((u) => {
                  const userIsAdmin = isUserAdmin(u);
                  const isPrimary = isBootstrapAccount(u);
                  const isSelf = u.uid === user?.uid;
                  const roles = getEffectiveRoles(u);
                  const isLastAdmin = userIsAdmin && totalAdminCount <= 1;

                  return (
                    <tr key={u.uid}>
                      <td className="px-6 py-3.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-[#132219]">{u.displayName}</span>
                          {isSelf && (
                            <span className="px-1.5 py-0.5 text-[10px] font-semibold bg-[#E6F4EE] text-[#14532D] rounded">
                              You
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-[#4A5D52] break-all">
                          {u.email || 'Email pending next sign-in'}
                        </p>
                      </td>
                      <td className="px-6 py-3.5">
                        <button
                          type="button"
                          onClick={() => void handleCopyUid(u.uid)}
                          className="inline-flex items-center gap-1 font-mono text-xs text-[#4A5D52] hover:text-[#14532D] cursor-pointer"
                          title={u.uid}
                        >
                          <span>{u.uid.slice(0, 10)}…</span>
                          {copiedUid === u.uid ? (
                            <Check className="w-3 h-3 text-[#065F46]" />
                          ) : (
                            <Copy className="w-3 h-3" />
                          )}
                        </button>
                      </td>
                      <td className="px-6 py-3.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="inline-flex items-center px-2 py-0.5 text-[11px] font-semibold capitalize bg-[#E6F4EE] text-[#14532D] border border-[#B6DFCD] rounded-md">
                            Active: {u.role}
                          </span>
                          {userIsAdmin && (
                            <span className="inline-flex items-center px-2 py-0.5 text-[10px] font-semibold bg-[#14532D] text-white rounded-md">
                              Admin
                            </span>
                          )}
                          {roles
                            .filter((r) => r !== 'admin' && r !== u.role)
                            .map((r) => (
                              <span
                                key={r}
                                className="inline-flex items-center px-2 py-0.5 text-[10px] font-medium capitalize bg-[#EDF2EE] text-[#4A5D52] rounded-md"
                              >
                                {r}
                              </span>
                            ))}
                        </div>
                      </td>
                      <td className="px-6 py-3.5 text-right">
                        {!userIsAdmin ? (
                          <button
                            type="button"
                            onClick={() => setConfirmAction({ type: 'promote', target: u })}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-[#14532D] hover:bg-[#0F3F22] rounded-lg cursor-pointer whitespace-nowrap"
                          >
                            <ShieldPlus className="w-3.5 h-3.5 shrink-0" />
                            Make Admin
                          </button>
                        ) : isPrimary || isLastAdmin ? (
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-[#4A5D52] bg-[#EDF2EE] rounded-md whitespace-nowrap">
                            {isPrimary ? 'Primary Admin' : 'Last Admin'}
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() =>
                              setConfirmAction({
                                type: 'revoke',
                                target: u,
                                marker: markerByUid.get(u.uid),
                              })
                            }
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-[#991B1B] bg-[#FEE2E2] border border-[#FCA5A5] hover:bg-[#FEE2E2]/80 rounded-lg cursor-pointer whitespace-nowrap"
                          >
                            <ShieldMinus className="w-3.5 h-3.5 shrink-0" />
                            {isSelf ? 'Step Down' : 'Revoke Admin'}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Immutable Admin Activity Log */}
      <section className="bg-white border border-[#DCE4DE] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#DCE4DE] flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-bold text-[#132219] flex items-center gap-2">
              <History className="w-4 h-4 text-[#14532D]" aria-hidden="true" />
              Admin Activity Log
            </h2>
            <p className="text-xs text-[#4A5D52] mt-0.5">
              Immutable audit record of every administrator promotion, revocation, and role update.
            </p>
          </div>
          <span className="text-xs font-medium text-[#4A5D52] whitespace-nowrap">
            Latest {activityLogs.length}
          </span>
        </div>

        <div className="divide-y divide-[#DCE4DE]">
          {activityLogs.length === 0 ? (
            <div className="p-8 text-center text-sm text-[#4A5D52]">
              No administrative role changes have been recorded yet.
            </div>
          ) : (
            activityLogs.map((log) => {
              const badge = ACTION_BADGES[log.action] || ACTION_BADGES.roles_updated;
              return (
                <div key={log.id} className="px-6 py-4 space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span
                      className={`inline-flex items-center px-2 py-0.5 text-[11px] font-semibold border rounded-md ${badge.className}`}
                    >
                      {badge.label}
                    </span>
                    <span className="text-xs text-[#7B8E82] tabular-nums">
                      {formatAuditTimestamp(log.createdAt)}
                    </span>
                  </div>
                  <p className="text-sm text-[#132219]">
                    <strong>{log.actorName}</strong>
                    {log.actorEmail ? (
                      <span className="text-[#4A5D52] text-xs"> ({log.actorEmail})</span>
                    ) : null}{' '}
                    → <strong>{log.targetName}</strong>
                    {log.targetEmail ? (
                      <span className="text-[#4A5D52] text-xs"> ({log.targetEmail})</span>
                    ) : null}
                  </p>
                  <p className="text-xs text-[#4A5D52]">{log.details}</p>
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* Confirmation Dialog */}
      {confirmAction && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget && !submitting) {
              setConfirmAction(null);
            }
          }}
        >
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="admin-confirm-title"
            aria-describedby="admin-confirm-desc"
            className="w-full max-w-md bg-white border border-[#DCE4DE] rounded-2xl shadow-xl overflow-hidden"
          >
            <div className="px-6 py-4 border-b border-[#DCE4DE] flex items-start justify-between gap-3">
              <div className="flex items-start gap-3">
                <div
                  className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                    confirmAction.type === 'promote'
                      ? 'bg-[#E6F4EE] text-[#14532D]'
                      : 'bg-[#FEE2E2] text-[#991B1B]'
                  }`}
                >
                  {confirmAction.type === 'promote' ? (
                    <ShieldPlus className="w-5 h-5" />
                  ) : (
                    <AlertTriangle className="w-5 h-5" />
                  )}
                </div>
                <div>
                  <h3 id="admin-confirm-title" className="text-base font-bold text-[#132219]">
                    {confirmAction.type === 'promote'
                      ? 'Promote to Administrator?'
                      : confirmAction.target.uid === user?.uid
                        ? 'Revoke your own Admin access?'
                        : 'Revoke Administrator access?'}
                  </h3>
                  <p id="admin-confirm-desc" className="text-xs text-[#4A5D52] mt-0.5 leading-relaxed">
                    {confirmAction.type === 'promote'
                      ? 'This account will immediately receive full Administrator permissions, including managing other administrators.'
                      : 'This account will immediately lose access to the Admin Dashboard. Their other authorized roles remain intact.'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={submitting}
                onClick={() => setConfirmAction(null)}
                aria-label="Close confirmation dialog"
                className="p-1.5 rounded-lg text-[#4A5D52] hover:bg-[#EDF2EE] cursor-pointer disabled:opacity-50"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="px-6 py-4 space-y-3 text-sm">
              <div className="bg-[#F6F8F6] border border-[#DCE4DE] rounded-xl p-3.5 space-y-1">
                <p className="font-bold text-[#132219]">{confirmAction.target.displayName}</p>
                <p className="text-xs text-[#4A5D52] break-all">
                  {confirmAction.target.email || 'Email not yet synced'}
                </p>
                <p className="font-mono text-[11px] text-[#7B8E82] break-all">
                  UID: {confirmAction.target.uid}
                </p>
              </div>
              <p className="text-xs text-[#4A5D52]">
                This action is verified server-side, notifies the affected user in real time, and is permanently recorded in the Admin Activity Log.
              </p>
            </div>

            <div className="px-6 py-4 border-t border-[#DCE4DE] bg-[#F6F8F6] flex items-center justify-end gap-2.5">
              <button
                type="button"
                disabled={submitting}
                onClick={() => setConfirmAction(null)}
                className="px-4 py-2 text-xs font-semibold text-[#132219] bg-white border border-[#DCE4DE] hover:bg-[#EDF2EE] rounded-lg cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void executeConfirmAction()}
                className={`inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white rounded-lg cursor-pointer disabled:opacity-50 ${
                  confirmAction.type === 'promote'
                    ? 'bg-[#14532D] hover:bg-[#0F3F22]'
                    : 'bg-[#991B1B] hover:bg-[#7F1D1D]'
                }`}
              >
                {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>
                  {submitting
                    ? 'Applying...'
                    : confirmAction.type === 'promote'
                      ? 'Confirm Promotion'
                      : 'Confirm Revocation'}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
