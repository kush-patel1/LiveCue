import { useEffect, useState } from 'react';
import { IconSettings, IconMoon, IconSun, IconTrash, IconGrid } from '../../Components/Icons/Icons';
import { CustomField, DEFAULT_FIELDS, getUserDefaultFields, saveUserDefaultFields } from '../../Interfaces/CustomField/CustomField';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { usePageTitle } from '../../Hooks/usePageTitle';
import './SettingsPage.css';
import logo from '../../Assets/Logo/LIVECUE-Logo.png';
import { Project } from '../../Interfaces/Project/Project';
import {
  auth, db, collection, getDocs, query, where, deleteDoc, doc,
  updateEmail, updatePassword, deleteUser,
  reauthenticateWithCredential, EmailAuthProvider,
} from '../../Backend/firebase';
import { useDisplayName, saveDisplayName, splitDisplayName } from '../../Hooks/useDisplayName';
import { UpgradeModal, UpgradeFeature } from '../../Components/UpgradeModal/UpgradeModal';
import { getDoc } from 'firebase/firestore';
import { signOut } from 'firebase/auth';
import { usePlan } from '../../Hooks/usePlan';
import { redirectToCustomerPortal, syncMyPlan } from '../../Services/StripeService/stripeService';
import { inviteTeamMember, removeTeamMember, leaveTeam, setMemberRole } from '../../Services/TeamService/teamService';
import { PLAN_LIMITS } from '../../Config/planLimits';
import { Team } from '../../Interfaces/Team/Team';

interface SettingsPageProps {
  projects: Project[];
  setProjects: React.Dispatch<React.SetStateAction<Project[]>>;
}

type ReauthAction = 'email' | 'delete-account' | null;

// Plain-language messages for Firebase Auth errors on the password form.
// Never echoes the password itself.
function passwordErrorMessage(code: string | undefined, duringReauth: boolean): string {
  switch (code) {
    case 'auth/wrong-password':
    case 'auth/invalid-credential':
    case 'auth/invalid-login-credentials':
      return 'Your current password is incorrect.';
    case 'auth/too-many-requests':
      return 'Too many attempts. Wait a few minutes and try again.';
    case 'auth/weak-password':
      return 'That new password is too weak. Use at least 7 characters.';
    case 'auth/password-does-not-meet-requirements':
      return 'That new password does not meet the password requirements. Try a longer one with a mix of letters, numbers and symbols.';
    case 'auth/requires-recent-login':
    case 'auth/user-token-expired':
      return 'For security, please log out and back in, then try again.';
    case 'auth/network-request-failed':
      return 'Network error. Check your connection and try again.';
    default:
      return duringReauth ? 'Could not verify your current password.' : 'Could not update your password. Please try again.';
  }
}

function SettingsPage({ projects, setProjects }: SettingsPageProps) {
  usePageTitle("Settings");
  const navigate = useNavigate();
  const currentUser = auth.currentUser;
  const {
    plan, loading: planLoading, hasStripeSubscription, teamId, isTeamOwner,
    planExpiry, billingInterval, subscriptionStatus, cancelAtPeriodEnd,
    canUseCustomFields, canUseProjectDefaults,
  } = usePlan(currentUser?.uid);
  const canEditDefaultFields = canUseCustomFields();
  const canEditDefaultTimes = canUseProjectDefaults();
  const [upgradeFeature, setUpgradeFeature] = useState<UpgradeFeature | null>(null);
  const displayName = useDisplayName();
  const [portalLoading, setPortalLoading] = useState(false);

  // Back from the Stripe billing portal (return_url has ?billing=updated):
  // pull the subscription from Stripe now so a plan change or cancellation
  // shows at once. usePlan's live listener picks up the write.
  const [searchParams] = useSearchParams();
  const billingReturn = searchParams.get('billing') === 'updated';
  useEffect(() => {
    if (billingReturn) syncMyPlan();
  }, [billingReturn]);

  const handleManageSubscription = async () => {
    setPortalLoading(true);
    // Clear the cached plan so any change made in the portal is re-read on return
    sessionStorage.removeItem('LIVECUE_PLAN');
    sessionStorage.removeItem('LIVECUE_HAS_SUB');
    try {
      await redirectToCustomerPortal();
    } catch {
      setPortalLoading(false);
      alert('Could not open the billing portal. Please try again.');
    }
  };

  // ── Team state ─────────────────────────────────────────────────────────────
  const [teamData, setTeamData] = useState<Team | null>(null);
  const [teamLoading, setTeamLoading] = useState(false);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteLoading, setInviteLoading] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [inviteLink, setInviteLink] = useState('');
  const [linkCopied, setLinkCopied] = useState(false);
  const [leaving, setLeaving] = useState(false);

  const planLimits = PLAN_LIMITS[plan];
  const isPaid = plan === 'pro' || plan === 'team';


  // ── Account state ─────────────────────────────────────────────────────────
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName]   = useState('');
  const [newEmail, setNewEmail]   = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [savingName, setSavingName] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [savingPassword, setSavingPassword] = useState(false);

  // ── Project defaults ───────────────────────────────────────────────────────
  const [defaultStart, setDefaultStart] = useState(() => localStorage.getItem('lc_default_start') || '09:00');
  const [defaultEnd,   setDefaultEnd]   = useState(() => localStorage.getItem('lc_default_end')   || '17:00');

  // Default cue fields: which columns every new cue sheet starts with.
  const [defaultFields, setDefaultFields] = useState<CustomField[]>(() => getUserDefaultFields());
  const [newFieldLabel, setNewFieldLabel] = useState('');

  // Editing the default cue fields is Pro (same gate as custom fields on a
  // cue sheet). Free users see the standard set read-only.
  const renameDefaultField = (id: string, label: string) => {
    if (!canEditDefaultFields) return;
    setDefaultFields(prev => prev.map(f => f.id === id ? { ...f, label } : f));
  };
  const removeDefaultField = (id: string) => {
    if (!canEditDefaultFields) { setUpgradeFeature('customFields'); return; }
    setDefaultFields(prev => prev.filter(f => f.id !== id));
  };
  const addDefaultField = () => {
    if (!canEditDefaultFields) { setUpgradeFeature('customFields'); return; }
    const label = newFieldLabel.trim();
    if (!label) return;
    setDefaultFields(prev => [...prev, { id: `field_${Date.now()}`, label, type: 'text' }]);
    setNewFieldLabel('');
  };
  const resetDefaultFields = () => setDefaultFields(DEFAULT_FIELDS);
  const handleSaveDefaultFields = () => {
    if (!canEditDefaultFields) { setUpgradeFeature('customFields'); return; }
    const cleaned = defaultFields.map(f => ({ ...f, label: f.label.trim() })).filter(f => f.label);
    if (cleaned.length === 0) { flash('Add at least one field before saving.', false); return; }
    saveUserDefaultFields(cleaned);
    setDefaultFields(cleaned);
    flash('Default cue fields saved. New cue sheets will start with these.');
  };

  // ── Reauthentication modal ─────────────────────────────────────────────────
  const [reauthAction, setReauthAction] = useState<ReauthAction>(null);
  const [reauthPassword, setReauthPassword] = useState('');

  // ── Feedback ──────────────────────────────────────────────────────────────
  const [feedback, setFeedback] = useState<{ msg: string; ok: boolean } | null>(null);

  // Fill the name fields from the current display name (which falls back to
  // the sign-up first/last name) until the person starts typing.
  useEffect(() => {
    if (nameTouched) return;
    const { firstName: f, lastName: l } = splitDisplayName(displayName);
    setFirstName(f);
    setLastName(l);
  }, [displayName, nameTouched]);

  useEffect(() => {
    if (currentUser?.email) setNewEmail(currentUser.email);
  }, [currentUser?.email]);

  // Free accounts never see saved custom defaults: show the standard set.
  useEffect(() => {
    if (!planLoading && !canEditDefaultFields) setDefaultFields(DEFAULT_FIELDS);
  }, [planLoading, canEditDefaultFields]);

  useEffect(() => {
    if (!teamId) { setTeamData(null); return; }
    setTeamLoading(true);
    getDoc(doc(db, 'teams', teamId))
      .then(snap => { if (snap.exists()) setTeamData({ id: snap.id, ...snap.data() } as Team); })
      .catch(() => {})
      .finally(() => setTeamLoading(false));
  }, [teamId]);

  const reloadTeam = async () => {
    if (!teamId) return;
    const snap = await getDoc(doc(db, 'teams', teamId));
    if (snap.exists()) setTeamData({ id: snap.id, ...snap.data() } as Team);
  };

  const handleInvite = async () => {
    const email = inviteEmail.trim().toLowerCase();
    if (!email) return;
    setInviteLoading(true);
    try {
      const { inviteLink: link } = await inviteTeamMember(email);
      setInviteEmail('');
      setInviteLink(link);
      setLinkCopied(false);
      await reloadTeam();
      flash(`${email} invited — share the link below, or they'll auto-join when they sign in.`);
    } catch (e: any) {
      flash(e.message || 'Failed to create invite.', false);
    } finally {
      setInviteLoading(false);
    }
  };

  const copyInviteLink = () => {
    navigator.clipboard.writeText(inviteLink).then(() => {
      setLinkCopied(true);
      setTimeout(() => setLinkCopied(false), 2000);
    });
  };

  const handleLeaveTeam = async () => {
    setLeaving(true);
    try {
      await leaveTeam();
      sessionStorage.removeItem('LIVECUE_PLAN');
      sessionStorage.removeItem('LIVECUE_TEAM');
      sessionStorage.removeItem('LIVECUE_TEAM_OWNER');
      flash('You left the team.');
      setTimeout(() => window.location.reload(), 800);
    } catch (e: any) {
      flash(e.message || 'Failed to leave team.', false);
      setLeaving(false);
    }
  };

  const handleRemoveMember = async (uid: string) => {
    setRemovingId(uid);
    try {
      await removeTeamMember({ uid });
      await reloadTeam();
      flash('Member removed.');
    } catch (e: any) {
      flash(e.message || 'Failed to remove member.', false);
    } finally {
      setRemovingId(null);
    }
  };

  const handleSetRole = async (uid: string, role: 'editor' | 'operator' | 'viewer') => {
    try {
      await setMemberRole(uid, role);
      await reloadTeam();
      flash('Role updated.');
    } catch (e: any) {
      flash(e.message || 'Failed to update role.', false);
    }
  };

  const handleRevokeInvite = async (email: string) => {
    setRemovingId(email);
    try {
      await removeTeamMember({ email });
      await reloadTeam();
      flash('Invite revoked.');
    } catch (e: any) {
      flash(e.message || 'Failed to revoke invite.', false);
    } finally {
      setRemovingId(null);
    }
  };

  const flash = (msg: string, ok = true) => {
    setFeedback({ msg, ok });
    setTimeout(() => setFeedback(null), 3500);
  };

  // ── Reauth helper ──────────────────────────────────────────────────────────
  const reauth = async (): Promise<boolean> => {
    if (!currentUser?.email) return false;
    try {
      const cred = EmailAuthProvider.credential(currentUser.email, reauthPassword);
      await reauthenticateWithCredential(currentUser, cred);
      return true;
    } catch {
      flash('Incorrect password. Please try again.', false);
      return false;
    }
  };

  // ── Save display name ──────────────────────────────────────────────────────
  const handleSaveName = async () => {
    if (!currentUser || savingName) return;
    if (!firstName.trim() && !lastName.trim()) { flash('Enter a first or last name.', false); return; }
    setSavingName(true);
    try {
      await saveDisplayName(firstName, lastName);
      setNameTouched(false);
      flash('Display name updated.');
    } catch { flash('Failed to update name.', false); }
    finally { setSavingName(false); }
  };

  // ── Change email (requires reauth) ────────────────────────────────────────
  const handleSaveEmail = async () => {
    if (!newEmail || newEmail === currentUser?.email) return;
    setReauthAction('email');
  };

  // Change password: the current password is checked by Firebase Auth
  // (reauthenticateWithCredential) and then the new one is set with
  // updatePassword. Neither is stored, logged, or sent anywhere else, and all
  // three fields are cleared as soon as the attempt finishes.
  const handleSavePassword = async () => {
    setPasswordError('');
    if (!currentUser?.email || savingPassword) return;
    if (!currentPassword) { setPasswordError('Enter your current password.'); return; }
    if (newPassword.length < 7) { setPasswordError('New password must be at least 7 characters.'); return; }
    if (newPassword !== confirmPassword) { setPasswordError('New passwords do not match.'); return; }
    if (newPassword === currentPassword) { setPasswordError('New password must be different from your current one.'); return; }

    setSavingPassword(true);
    try {
      const cred = EmailAuthProvider.credential(currentUser.email, currentPassword);
      await reauthenticateWithCredential(currentUser, cred);
    } catch (e: any) {
      setPasswordError(passwordErrorMessage(e?.code, true));
      setCurrentPassword('');
      setSavingPassword(false);
      return;
    }
    try {
      await updatePassword(currentUser, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      flash('Password updated.');
    } catch (e: any) {
      setPasswordError(passwordErrorMessage(e?.code, false));
    } finally {
      setSavingPassword(false);
    }
  };

  // ── Confirm reauth and execute pending action ──────────────────────────────
  const handleReauthConfirm = async () => {
    const ok = await reauth();
    if (!ok) return;
    setReauthPassword('');

    if (reauthAction === 'email') {
      try {
        await updateEmail(currentUser!, newEmail);
        flash('Email updated.');
      } catch (e: any) { flash(e.message || 'Failed to update email.', false); }
    } else if (reauthAction === 'delete-account') {
      try {
        // Delete all projects and their cues
        const uid = currentUser!.uid;
        const pSnap = await getDocs(query(collection(db, 'projects'), where('owner', '==', uid)));
        for (const p of pSnap.docs) {
          const cSnap = await getDocs(query(collection(db, 'cues'), where('projectRef', '==', p.id)));
          await Promise.all(cSnap.docs.map(c => deleteDoc(doc(db, 'cues', c.id))));
          await deleteDoc(doc(db, 'projects', p.id));
        }
        await deleteUser(currentUser!);
        setProjects([]);
        navigate('/');
      } catch (e: any) { flash(e.message || 'Failed to delete account.', false); }
    }

    setReauthAction(null);
  };

  // ── Save project defaults ──────────────────────────────────────────────────
  const handleSaveDefaults = () => {
    if (!canEditDefaultTimes) { setUpgradeFeature('projectDefaults'); return; }
    localStorage.setItem('lc_default_start', defaultStart);
    localStorage.setItem('lc_default_end', defaultEnd);
    flash('Default times saved.');
  };

  // ── Delete all projects ────────────────────────────────────────────────────
  const [confirmDeleteAll, setConfirmDeleteAll] = useState(false);
  const handleDeleteAllProjects = async () => {
    if (!currentUser) return;
    try {
      const uid = currentUser.uid;
      const pSnap = await getDocs(query(collection(db, 'projects'), where('owner', '==', uid)));
      for (const p of pSnap.docs) {
        const cSnap = await getDocs(query(collection(db, 'cues'), where('projectRef', '==', p.id)));
        await Promise.all(cSnap.docs.map(c => deleteDoc(doc(db, 'cues', c.id))));
        await deleteDoc(doc(db, 'projects', p.id));
      }
      setProjects([]);
      setConfirmDeleteAll(false);
      flash('All projects deleted.');
    } catch { flash('Failed to delete projects.', false); }
  };

  return (
    <div className="sp-shell">

      {/* ── Sidebar ── */}
      <aside className="hp-sidebar">
        <div className="hp-sb-logo">
          <img src={logo} alt="LiveCue" className="hp-sb-logo-img" onClick={() => navigate('/HomePage')} />
        </div>
        <nav className="hp-sb-nav">
          <div className="hp-sb-item" onClick={() => navigate('/HomePage')}>
            <span className="hp-sb-icon"><IconGrid size={17} /></span>Projects
          </div>
          <div className="hp-sb-item active">
            <span className="hp-sb-icon"><IconSettings size={17} /></span>Settings
          </div>
        </nav>
        <div className="hp-sb-footer">
          {(() => {
            const dn = displayName;
            const initials = dn.split(' ').filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('') || (currentUser?.email?.[0].toUpperCase() ?? '?');
            return (
              <div className="hp-sb-user">
                <div className="hp-sb-avatar">{initials}</div>
                <div className="hp-sb-user-info">
                  {dn && <div className="hp-sb-name">{dn}</div>}
                  <div className="hp-sb-email">{currentUser?.email}</div>
                </div>
              </div>
            );
          })()}
          <button className="hp-sb-logout" onClick={async () => { await signOut(auth); navigate('/login'); }}>
            Log out
          </button>
        </div>
      </aside>

      {/* ── Main ── */}
      <main className="sp-main">
        <div className="sp-topbar">
          <div className="sp-topbar-title">Settings</div>
          <div className="sp-topbar-sub">Manage your account and preferences</div>
        </div>

        {feedback && (
          <div className={`sp-feedback ${feedback.ok ? 'sp-feedback-ok' : 'sp-feedback-err'}`}>
            {feedback.msg}
          </div>
        )}

        <div className="sp-content">

          {/* ── Plan ── */}
          <div className="sp-section">
            <div className="sp-section-label">Plan</div>
            <div className="sp-card sp-card-plan">

              {/* Badge row */}
              <div className="sp-plan-header">
                <div className="sp-plan-badge-wrap">
                  <span className={`sp-plan-badge sp-plan-badge--${plan}`}>
                    {plan.charAt(0).toUpperCase() + plan.slice(1)}
                  </span>
                  {!planLoading && !isPaid && (
                    <span className="sp-plan-tagline">Free forever · upgrade anytime</span>
                  )}
                </div>
                {isPaid && hasStripeSubscription ? (
                  <button
                    className="sp-btn-save"
                    onClick={handleManageSubscription}
                    disabled={portalLoading}
                  >
                    {portalLoading ? 'Opening…' : 'Manage Subscription'}
                  </button>
                ) : !isPaid ? (
                  <button className="sp-btn-upgrade" onClick={() => navigate('/pricing')}>
                    Upgrade to Pro
                  </button>
                ) : null}
              </div>

              {/* Billing status */}
              {isPaid && hasStripeSubscription && (
                <div className="sp-billing-status">
                  {subscriptionStatus === 'past_due' && (
                    <div className="sp-billing-alert sp-billing-alert--warn">
                      ⚠ Your last payment failed. Update your card in Manage
                      Subscription to keep your {plan === 'team' ? 'Team' : 'Pro'} access.
                    </div>
                  )}
                  {cancelAtPeriodEnd && planExpiry && (
                    <div className="sp-billing-alert sp-billing-alert--info">
                      Your subscription is canceled and will end on{' '}
                      {new Date(planExpiry).toLocaleDateString([], { month: 'long', day: 'numeric', year: 'numeric' })}.
                      You keep full access until then — resubscribe anytime from Manage Subscription.
                    </div>
                  )}
                  {!cancelAtPeriodEnd && subscriptionStatus === 'active' && planExpiry && (
                    <div className="sp-billing-line">
                      Billed {billingInterval === 'yearly' ? 'yearly' : 'monthly'} · renews{' '}
                      {new Date(planExpiry).toLocaleDateString([], { month: 'long', day: 'numeric', year: 'numeric' })}
                    </div>
                  )}
                </div>
              )}

              {/* Usage bars */}
              <div className="sp-plan-usage">
                {/* Projects */}
                <div className="sp-usage-row">
                  <div className="sp-usage-label">
                    <span>Projects</span>
                    <span className="sp-usage-count">
                      {planLimits.maxProjects === -1
                        ? `${projects.length} / Unlimited`
                        : `${projects.length} / ${planLimits.maxProjects}`}
                    </span>
                  </div>
                  <div className="sp-usage-bar">
                    <div
                      className="sp-usage-fill"
                      style={{
                        width: planLimits.maxProjects === -1
                          ? '0%'
                          : `${Math.min(100, (projects.length / planLimits.maxProjects) * 100)}%`,
                        background: planLimits.maxProjects !== -1 && projects.length >= planLimits.maxProjects
                          ? 'var(--sp-danger, #e05252)'
                          : undefined,
                      }}
                    />
                  </div>
                </div>

                {/* AI imports */}
                <div className="sp-usage-row">
                  <div className="sp-usage-label">
                    <span>AI imports this month</span>
                    <span className="sp-usage-count">
                      {planLimits.aiImportsPerMonth === 0
                        ? 'Not included'
                        : `0 / ${planLimits.aiImportsPerMonth}`}
                    </span>
                  </div>
                  {planLimits.aiImportsPerMonth > 0 && (
                    <div className="sp-usage-bar">
                      <div className="sp-usage-fill" style={{ width: '0%' }} />
                    </div>
                  )}
                </div>

                {/* Feature flags */}
                <div className="sp-plan-features">
                  {[
                    { label: 'Unlimited cues',       on: planLimits.maxCues === -1 },
                    { label: 'Custom fields',         on: planLimits.customFields },
                    { label: 'Drag-to-reorder',       on: planLimits.dragReorder },
                    { label: `${planLimits.teamSeats > 1 ? planLimits.teamSeats + ' team seats' : '1 seat'}`, on: true },
                  ].map(({ label, on }) => (
                    <div key={label} className={`sp-plan-feat ${on ? '' : 'sp-plan-feat--off'}`}>
                      <span className="sp-plan-feat-dot">{on ? '✓' : '✗'}</span>
                      {label}
                    </div>
                  ))}
                </div>
              </div>

            </div>
          </div>

          {/* ── Team (owner view) ── */}
          {plan === 'team' && teamId && isTeamOwner && (
            <div className="sp-section">
              <div className="sp-section-label">Team</div>
              <div className="sp-card">
                <div className="sp-team-header">
                  <div className="sp-card-title">Team Members</div>
                  {teamData && (
                    <span className="sp-team-seats">
                      {(teamData.memberIds?.length ?? 0) + (teamData.pendingInvites?.length ?? 0) + 1} / {teamData.seats} seats used
                    </span>
                  )}
                </div>
                <div className="sp-card-desc">
                  Invite teammates by email. They join automatically the next time they sign
                  in with that address — or share the invite link directly.
                </div>

                {teamLoading ? (
                  <div className="sp-team-empty">Loading…</div>
                ) : (
                  <>
                    <div className="sp-team-list">
                      {/* Owner row */}
                      <div className="sp-team-member">
                        <div className="sp-team-avatar">
                          {(currentUser?.displayName?.[0] ?? currentUser?.email?.[0] ?? '?').toUpperCase()}
                        </div>
                        <div className="sp-team-member-info">
                          <span className="sp-team-member-name">
                            {currentUser?.displayName || currentUser?.email}
                          </span>
                          <span className="sp-team-member-role">Owner</span>
                        </div>
                      </div>

                      {/* Accepted members */}
                      {(teamData?.memberIds ?? []).map(uid => {
                        const info = teamData?.memberInfo?.[uid];
                        const name = info?.displayName || info?.email || uid;
                        return (
                          <div key={uid} className="sp-team-member">
                            <div className="sp-team-avatar sp-team-avatar--member">
                              {(name[0] ?? 'M').toUpperCase()}
                            </div>
                            <div className="sp-team-member-info">
                              <span className="sp-team-member-name">{name}</span>
                              <span className="sp-team-member-role">
                                {info?.email && info.email !== name ? info.email : 'Member'}
                              </span>
                            </div>
                            <select
                              className="sp-role-select"
                              value={info?.role ?? 'editor'}
                              disabled={removingId === uid}
                              onChange={(e) => handleSetRole(uid, e.target.value as 'editor' | 'operator' | 'viewer')}
                              title="Member role"
                            >
                              <option value="editor">Editor</option>
                              <option value="operator">Operator</option>
                              <option value="viewer">Viewer</option>
                            </select>
                            <button
                              className="sp-team-remove"
                              onClick={() => handleRemoveMember(uid)}
                              disabled={removingId === uid}
                            >
                              {removingId === uid ? '…' : 'Remove'}
                            </button>
                          </div>
                        );
                      })}

                      {/* Pending invites */}
                      {(teamData?.pendingInvites ?? []).map(email => (
                        <div key={email} className="sp-team-member sp-team-member--pending">
                          <div className="sp-team-avatar sp-team-avatar--pending">?</div>
                          <div className="sp-team-member-info">
                            <span className="sp-team-member-name">{email}</span>
                            <span className="sp-team-member-role sp-team-member-role--pending">Invite pending</span>
                          </div>
                          <button
                            className="sp-team-remove"
                            onClick={() => handleRevokeInvite(email)}
                            disabled={removingId === email}
                          >
                            {removingId === email ? '…' : 'Revoke'}
                          </button>
                        </div>
                      ))}

                      {(teamData?.memberIds?.length ?? 0) === 0 &&
                       (teamData?.pendingInvites?.length ?? 0) === 0 && (
                        <div className="sp-team-empty">No members yet. Send your first invite below.</div>
                      )}
                    </div>

                    {/* Copyable invite link (after creating an invite) */}
                    {inviteLink && (
                      <div className="sp-invite-link-row">
                        <div className="sp-url-display">{inviteLink}</div>
                        <button className="sp-btn-ghost" onClick={copyInviteLink}>
                          {linkCopied ? '✓ Copied' : 'Copy link'}
                        </button>
                      </div>
                    )}

                    {/* Invite input */}
                    {teamData && ((teamData.memberIds?.length ?? 0) + (teamData.pendingInvites?.length ?? 0)) < (teamData.seats - 1) ? (
                      <div className="sp-team-invite">
                        <input
                          className="sp-input"
                          type="email"
                          placeholder="teammate@example.com"
                          value={inviteEmail}
                          onChange={e => setInviteEmail(e.target.value)}
                          onKeyDown={e => { if (e.key === 'Enter') handleInvite(); }}
                        />
                        <button
                          className="sp-btn-save"
                          onClick={handleInvite}
                          disabled={!inviteEmail.trim() || inviteLoading}
                        >
                          {inviteLoading ? 'Inviting…' : 'Invite'}
                        </button>
                      </div>
                    ) : (
                      <div className="sp-team-full">All seats are allocated. Remove a member or revoke an invite to free one up.</div>
                    )}

                    <p className="sp-role-legend">
                      <strong>Editor</strong> — full access to build and edit cue sheets.<br />
                      <strong>Operator</strong> — can run the live show (advance cues, broadcast) but not edit.<br />
                      <strong>Viewer</strong> — read-only.
                    </p>
                  </>
                )}
              </div>
            </div>
          )}

          {/* ── Team (member view) ── */}
          {plan === 'team' && teamId && !isTeamOwner && (
            <div className="sp-section">
              <div className="sp-section-label">Team</div>
              <div className="sp-card">
                <div className="sp-card-title">Your Team</div>
                <div className="sp-card-desc">
                  {teamData?.ownerInfo?.displayName
                    ? <>You're a member of <strong>{teamData.ownerInfo.displayName}</strong>'s team, which gives you full Team access.</>
                    : <>You're a member of a team, which gives you full Team access.</>}
                </div>

                {!teamLoading && teamData && (
                  <div className="sp-team-list">
                    <div className="sp-team-member">
                      <div className="sp-team-avatar">
                        {(teamData.ownerInfo?.displayName?.[0] ?? teamData.ownerInfo?.email?.[0] ?? 'O').toUpperCase()}
                      </div>
                      <div className="sp-team-member-info">
                        <span className="sp-team-member-name">
                          {teamData.ownerInfo?.displayName || teamData.ownerInfo?.email || 'Team owner'}
                        </span>
                        <span className="sp-team-member-role">Owner</span>
                      </div>
                    </div>
                    <div className="sp-team-member">
                      <div className="sp-team-avatar sp-team-avatar--member">
                        {(currentUser?.displayName?.[0] ?? currentUser?.email?.[0] ?? 'Y').toUpperCase()}
                      </div>
                      <div className="sp-team-member-info">
                        <span className="sp-team-member-name">{currentUser?.displayName || currentUser?.email}</span>
                        <span className="sp-team-member-role">You</span>
                      </div>
                    </div>
                  </div>
                )}

                <div className="sp-team-invite">
                  <button
                    className="sp-btn-danger"
                    onClick={handleLeaveTeam}
                    disabled={leaving}
                  >
                    {leaving ? 'Leaving…' : 'Leave team'}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ── Account ── */}
          <div className="sp-section">
            <div className="sp-section-label">Account</div>

            {/* Display name */}
            <div className="sp-card">
              <div className="sp-card-title">Display Name</div>
              <div className="sp-card-desc">This name is visible only to you.</div>
              <div className="sp-inline-fields">
                <input className="sp-input" placeholder="First name" value={firstName} autoComplete="given-name"
                  onChange={e => { setNameTouched(true); setFirstName(e.target.value); }} />
                <input className="sp-input" placeholder="Last name" value={lastName} autoComplete="family-name"
                  onChange={e => { setNameTouched(true); setLastName(e.target.value); }} />
              </div>
              <button className="sp-btn-save" onClick={handleSaveName} disabled={savingName}>
                {savingName ? 'Saving…' : 'Save Name'}
              </button>
            </div>

            {/* Change email */}
            <div className="sp-card">
              <div className="sp-card-title">Email Address</div>
              <div className="sp-card-desc">You'll be asked to confirm your current password.</div>
              <input className="sp-input" type="email" placeholder="New email address"
                value={newEmail} onChange={e => setNewEmail(e.target.value)} />
              <button className="sp-btn-save" onClick={handleSaveEmail}
                disabled={!newEmail || newEmail === currentUser?.email}>
                Update Email
              </button>
            </div>

            {/* Change password */}
            <div className="sp-card">
              <div className="sp-card-title">Password</div>
              <div className="sp-card-desc">Enter your current password, then choose a new one with at least 7 characters.</div>
              <form className="sp-password-form" onSubmit={e => { e.preventDefault(); handleSavePassword(); }}>
                {/* Hidden username lets password managers file the new password under the right account. */}
                <input type="text" name="username" autoComplete="username" value={currentUser?.email ?? ''}
                  readOnly hidden />
                <input className="sp-input" type="password" placeholder="Current password" name="current-password"
                  autoComplete="current-password" aria-label="Current password"
                  value={currentPassword} onChange={e => { setCurrentPassword(e.target.value); setPasswordError(''); }} />
                <input className="sp-input" type="password" placeholder="New password" name="new-password"
                  autoComplete="new-password" aria-label="New password"
                  value={newPassword} onChange={e => { setNewPassword(e.target.value); setPasswordError(''); }} />
                <input className="sp-input" type="password" placeholder="Confirm new password" name="confirm-new-password"
                  autoComplete="new-password" aria-label="Confirm new password"
                  value={confirmPassword} onChange={e => { setConfirmPassword(e.target.value); setPasswordError(''); }} />
                {passwordError && <div className="sp-field-error" role="alert">{passwordError}</div>}
                <button className="sp-btn-save" type="submit"
                  disabled={savingPassword || !currentPassword || !newPassword || !confirmPassword}>
                  {savingPassword ? 'Updating…' : 'Update Password'}
                </button>
              </form>
            </div>
          </div>

          {/* ── Appearance ── */}
          <div className="sp-section">
            <div className="sp-section-label">Appearance</div>
            <div className="sp-row">
              <div className="sp-row-info">
                <div className="sp-row-title">Theme</div>
                <div className="sp-row-desc">Light mode is coming soon — the app runs in dark mode for now.</div>
              </div>
              <div className="sp-theme-toggle">
                <button className="sp-theme-btn active" disabled>
                  <IconMoon size={15} /> Dark
                </button>
                <button className="sp-theme-btn sp-theme-btn--soon" disabled title="Coming soon">
                  <IconSun size={15} /> Light · soon
                </button>
              </div>
            </div>
          </div>

          {/* ── Project Defaults ── */}
          <div className="sp-section">
            <div className="sp-section-label">Project Defaults</div>
            <div className="sp-card">
              <div className="sp-card-title">
                Default Event Times
                {!canEditDefaultTimes && <span className="sp-pro-badge">Pro</span>}
              </div>
              <div className="sp-card-desc">Pre-filled start and end times when creating a new project.</div>
              <div className="sp-inline-fields">
                <div className="sp-field-group">
                  <label className="sp-field-label">Start Time</label>
                  <input className="sp-input" type="time" value={defaultStart} disabled={!canEditDefaultTimes}
                    onChange={e => setDefaultStart(e.target.value)} />
                </div>
                <div className="sp-field-group">
                  <label className="sp-field-label">End Time</label>
                  <input className="sp-input" type="time" value={defaultEnd} disabled={!canEditDefaultTimes}
                    onChange={e => setDefaultEnd(e.target.value)} />
                </div>
              </div>
              {canEditDefaultTimes ? (
                <button className="sp-btn-save" onClick={handleSaveDefaults}>Save Defaults</button>
              ) : (
                <button className="sp-btn-upgrade" onClick={() => setUpgradeFeature('projectDefaults')}>Upgrade to set defaults</button>
              )}
            </div>

            <div className="sp-card">
              <div className="sp-card-title">
                Default Cue Fields
                {!canEditDefaultFields && <span className="sp-pro-badge">Pro</span>}
              </div>
              <div className="sp-card-desc">
                The columns every new cue sheet starts with. Set them once so you don't have to
                delete the standard fields and re-add your own each time.
              </div>

              <div className="sp-fields-list">
                {defaultFields.map((f) => (
                  <div className="sp-field-row" key={f.id}>
                    <input
                      className="sp-input sp-field-input"
                      value={f.label}
                      aria-label="Field name"
                      readOnly={!canEditDefaultFields}
                      onChange={(e) => renameDefaultField(f.id, e.target.value)}
                    />
                    {canEditDefaultFields && <button
                      className="sp-field-remove"
                      onClick={() => removeDefaultField(f.id)}
                      title="Remove field"
                      aria-label={`Remove ${f.label || 'field'}`}
                    >
                      <IconTrash size={15} />
                    </button>}
                  </div>
                ))}
                {defaultFields.length === 0 && (
                  <div className="sp-card-desc">No fields yet — add at least one below.</div>
                )}
              </div>

              {canEditDefaultFields ? (<>
              <div className="sp-field-add">
                <input
                  className="sp-input"
                  placeholder="Add a field (e.g. Camera, Mic)…"
                  value={newFieldLabel}
                  onChange={(e) => setNewFieldLabel(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addDefaultField(); } }}
                />
                <button className="sp-btn-secondary" onClick={addDefaultField} disabled={!newFieldLabel.trim()}>
                  Add field
                </button>
              </div>

              <div className="sp-field-actions">
                <button className="sp-btn-save" onClick={handleSaveDefaultFields}>Save Cue Fields</button>
                <button className="sp-btn-text" onClick={resetDefaultFields}>Reset to standard</button>
              </div>
              </>) : (
                <div className="sp-field-actions">
                  <button className="sp-btn-upgrade" onClick={() => setUpgradeFeature('customFields')}>
                    Upgrade to customize fields
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* ── Danger Zone ── */}
          <div className="sp-section">
            <div className="sp-section-label sp-section-label-danger">Danger Zone</div>

            <div className="sp-card sp-card-danger">
              <div className="sp-danger-row">
                <div>
                  <div className="sp-card-title">Delete All Projects</div>
                  <div className="sp-card-desc">Permanently removes all {projects.length} project{projects.length !== 1 ? 's' : ''} and their cues.</div>
                </div>
                <button className="sp-btn-danger" onClick={() => setConfirmDeleteAll(true)}
                  disabled={projects.length === 0}>
                  Delete All
                </button>
              </div>
            </div>

            <div className="sp-card sp-card-danger">
              <div className="sp-danger-row">
                <div>
                  <div className="sp-card-title">Delete Account</div>
                  <div className="sp-card-desc">
                    Permanently deletes your account and all associated data. This cannot be undone.
                    {hasStripeSubscription && ' Your paid subscription is cancelled immediately and you will not be charged again.'}
                  </div>
                </div>
                <button className="sp-btn-danger" onClick={() => setReauthAction('delete-account')}>
                  Delete Account
                </button>
              </div>
            </div>
          </div>

        </div>
      </main>

      {/* ── Reauthentication modal ── */}
      {reauthAction && (
        <div className="confirm-overlay" onClick={() => { setReauthAction(null); setReauthPassword(''); }}>
          <div className="confirm-modal" onClick={e => e.stopPropagation()}>
            <h3 className="inter-bold" style={{ color: 'var(--text-primary)', marginBottom: 8 }}>
              Confirm your password
            </h3>
            <p style={{ color: 'var(--text-muted)', fontSize: 13, marginBottom: 20 }}>
              {reauthAction === 'delete-account'
                ? `Enter your current password to permanently delete your account.${hasStripeSubscription ? ' Your subscription will be cancelled.' : ''}`
                : 'Enter your current password to continue.'}
            </p>
            <input
              className="sp-input"
              type="password"
              placeholder="Current password"
              value={reauthPassword}
              onChange={e => setReauthPassword(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') handleReauthConfirm(); }}
              autoFocus
            />
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 20 }}>
              <button className="confirm-btn-cancel" onClick={() => { setReauthAction(null); setReauthPassword(''); }}>
                Cancel
              </button>
              <button
                className={reauthAction === 'delete-account' ? 'confirm-btn-delete' : 'sp-btn-save'}
                onClick={handleReauthConfirm}
                disabled={!reauthPassword}
              >
                {reauthAction === 'delete-account' ? 'Delete Account' : 'Confirm'}
              </button>
            </div>
          </div>
        </div>
      )}

      {upgradeFeature && (
        <UpgradeModal feature={upgradeFeature} currentPlan={plan} onClose={() => setUpgradeFeature(null)} />
      )}

      {/* ── Delete all projects confirmation ── */}
      {confirmDeleteAll && (
        <div className="confirm-overlay" onClick={() => setConfirmDeleteAll(false)}>
          <div className="confirm-modal" onClick={e => e.stopPropagation()}>
            <h3 className="inter-bold" style={{ color: 'var(--text-primary)', marginBottom: 8 }}>
              Delete all projects?
            </h3>
            <p style={{ color: 'var(--text-muted)', fontSize: 13, marginBottom: 24 }}>
              This will permanently delete all <strong style={{ color: 'var(--text-primary)' }}>{projects.length} project{projects.length !== 1 ? 's' : ''}</strong> and every cue inside them. This cannot be undone.
            </p>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
              <button className="confirm-btn-cancel" onClick={() => setConfirmDeleteAll(false)}>Cancel</button>
              <button className="confirm-btn-delete" onClick={handleDeleteAllProjects}>Delete All</button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}

export default SettingsPage;
