import React from "react";
import { useQuery, useMutation } from "convex/react";
import { api } from "@/convexApi";
import { DB } from "@/data";
import { csvCell, downloadText, formatBytes } from "@/lib/download";
import { Icon } from "@/components/icons";
import { fmtTB, pct, TIER_META, tierKind, Badge, StatusBadge, Bar, Modal, PageHead, getVar } from "@/components/components";
const h: any = React.createElement;
type ScreenProps = Record<string, any>;


/* ============================================================
   DriveOS — Settings
   ============================================================ */


  

  const SECTIONS = [
    { id: "team", label: "Team Members", icon: "users" },
    { id: "drives", label: "Tracked Drives", icon: "hdd" },
    { id: "agents", label: "Machines / Agents", icon: "cpu" },
    { id: "templates", label: "Folder Templates", icon: "folder" },
    { id: "rules", label: "Cleanup Rules", icon: "broom" },
    { id: "classify", label: "File Classification", icon: "filter" },
    { id: "cloud", label: "Cloud Integrations", icon: "cloud" },
    { id: "tiers", label: "Storage Tiers", icon: "layers" },
    { id: "safedelete", label: "Quarantine & Safe Delete", icon: "shield" },
    { id: "notif", label: "Notifications", icon: "bell" },
    { id: "audit", label: "Audit Log", icon: "list" },
  ];

  function Toggle({ on, onChange, label, disabled }: { on: boolean; onChange: (next: boolean) => void; label?: string; disabled?: boolean }) {
    return h("button", { type: "button", role: "switch", "aria-label": label || "Toggle setting", "aria-checked": on, disabled, onClick: () => onChange(!on), style: { width: 42, height: 24, borderRadius: 99, flexShrink: 0, cursor: disabled ? "default" : "pointer", opacity: disabled ? .55 : 1, background: on ? "var(--accent)" : "var(--bg-elevated)", border: "1px solid " + (on ? "var(--accent-lo)" : "var(--line-strong)"), position: "relative", transition: "background .15s" } },
      h("span", { style: { position: "absolute", top: 2, left: on ? 20 : 2, width: 18, height: 18, borderRadius: 99, background: "#fff", transition: "left .15s", boxShadow: "0 1px 3px rgba(0,0,0,.4)" } }));
  }
  function Row({ title, desc, control }: ScreenProps) {
    return h("div", { className: "spread", style: { padding: "15px 0", borderBottom: "1px solid var(--line-faint)" } },
      h("div", { style: { minWidth: 0, paddingRight: 20 } }, h("div", { className: "hi", style: { fontWeight: 600, fontSize: 13.5 } }, title), desc && h("div", { className: "muted", style: { fontSize: 12, marginTop: 3 } }, desc)),
      h("div", { style: { flexShrink: 0 } }, control));
  }

  function SettingsScreen({ go, toast }: ScreenProps) {
    const [sec, setSec] = React.useState("team");
    return h("div", { className: "page-inner" },
      h(PageHead, { eyebrow: "System", title: "Settings", desc: "Configure team, agents, templates, rules, and the safety behavior of DriveOS." }),
      h("div", { style: { display: "grid", gridTemplateColumns: "232px 1fr", gap: "var(--gap)", alignItems: "start" } },
        // sub-nav
        h("div", { className: "card fade-up", style: { padding: 8, position: "sticky", top: 0 } },
          SECTIONS.map((s) => h("div", { key: s.id, className: "nav-item " + (sec === s.id ? "active" : ""), onClick: () => setSec(s.id), style: { marginBottom: 1 } },
            h(Icon, { name: s.icon, size: 16 }), h("span", null, s.label)))),
        // content
        h("div", { key: sec, className: "fade-up", style: { minWidth: 0 } },
          sec === "team" && h(TeamSettings, { toast }),
          sec === "drives" && h(DriveSettings, { toast }),
          sec === "agents" && h(AgentSettings, { toast }),
          sec === "templates" && h(TemplateSettings, { toast }),
          sec === "rules" && h(RuleSettings, { toast }),
          sec === "classify" && h(ClassifySettings, null),
          sec === "cloud" && h(CloudSettings, { toast }),
          sec === "tiers" && h(TierSettings, null),
          sec === "safedelete" && h(SafeDeleteSettings, { toast }),
          sec === "notif" && h(NotifSettings, null),
          sec === "audit" && h(AuditSettings, null))));
  }

  function Panel({ title, desc, action, children }: ScreenProps) {
    return h("div", { className: "card" },
      h("div", { className: "card-head" }, h("div", null, h("div", { className: "card-title" }, title), desc && h("div", { className: "muted", style: { fontSize: 12, marginTop: 2 } }, desc)), action && h("div", { className: "right" }, action)),
      h("div", { className: "card-pad" }, children));
  }

  // Administrators issue private, single-use invitation links for new members.
  function TeamSettings({ toast }: ScreenProps) {
    const context = useQuery(api.tenants.currentContext);
    const canManage = context?.member.role === "admin";
    const members = useQuery(api.admin.listTeamMembers) || [];
    const addMember = useMutation(api.admin.addTeamMember);
    const [adding, setAdding] = React.useState(false);
    const [form, setForm] = React.useState({ name: "", email: "", role: "editor" });
    const [invitation, setInvitation] = React.useState<{ url: string; email: string; expiresAt: number } | null>(null);
    const [busy, setBusy] = React.useState(false);

    const submit = async () => {
      if (busy || !form.email.trim() || !form.name.trim()) return;
      setBusy(true);
      try {
        const result = await addMember({ name: form.name.trim(), email: form.email.trim(), role: form.role });
        if (result.invitationToken) {
          const url = new URL(window.location.href);
          url.search = "";
          url.hash = `invite/${result.invitationToken}/${encodeURIComponent(form.email.trim().toLowerCase())}`;
          setInvitation({ url: url.toString(), email: form.email.trim(), expiresAt: result.invitationExpiresAt });
          toast("Invitation link created", "user", "ok");
        } else {
          toast("Member updated", "user", "ok");
        }
        setAdding(false);
        setForm({ name: "", email: "", role: "editor" });
      } catch (err: any) {
        toast(err?.data || err?.message || "Could not add member", "alert", "risk");
      } finally {
        setBusy(false);
      }
    };

    return h(Panel, { title: "Team Members", desc: "Create a private invitation link for a new member. Links expire after seven days; adding a pending member again replaces their previous link.",
      action: canManage && h("button", { className: "btn sm primary", onClick: () => setAdding(!adding) }, h(Icon, { name: "plus", size: 14 }), "Add member") },
      invitation && h("div", { style: { padding: 15, border: "1px solid var(--accent-line)", borderRadius: "var(--r)", marginBottom: 14 } },
        h("div", { className: "hi", style: { fontWeight: 600 } }, `Invitation for ${invitation.email}`),
        h("p", { className: "muted", style: { fontSize: 12 } }, `Share this link privately with the recipient. It can be used once and expires ${new Date(invitation.expiresAt).toLocaleString()}.`),
        h("input", { className: "input mono", "aria-label": "Invitation link", readOnly: true, value: invitation.url, onFocus: (event: React.FocusEvent<HTMLInputElement>) => event.target.select() }),
        h("button", { className: "btn sm ghost", style: { marginTop: 9 }, onClick: () => setInvitation(null) }, "Dismiss link")),
      adding && canManage && h("div", { style: { padding: "14px 15px", borderRadius: "var(--r)", background: "var(--bg-surface)", border: "1px solid var(--accent-line)", marginBottom: 14, display: "grid", gridTemplateColumns: "1fr 1fr auto auto", gap: 9, alignItems: "end" } },
        h("div", null, h("label", { className: "field-label" }, "Name"), h("input", { className: "input", value: form.name, placeholder: "Jane Editor", onChange: (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, name: e.target.value }) })),
        h("div", null, h("label", { className: "field-label" }, "Email"), h("input", { className: "input", type: "email", value: form.email, placeholder: "jane@studio.com", onChange: (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, email: e.target.value }) })),
        h("select", { className: "select", value: form.role, onChange: (e: React.ChangeEvent<HTMLSelectElement>) => setForm({ ...form, role: e.target.value }) },
          ["admin", "producer", "editor", "assistant_editor", "viewer"].map((r) => h("option", { key: r, value: r }, r))),
        h("button", { className: "btn primary", disabled: busy || !form.email || !form.name, onClick: submit }, busy ? "…" : "Add")),

      members.length === 0 && h("div", { className: "empty", style: { padding: "24px 0" } }, h("div", { className: "muted" }, "No team members yet. Add the first one above.")),
      members.length > 0 && h("table", { className: "tbl" },
        h("thead", null, h("tr", null, ["Member", "Email", "Role"].map((c, i) => h("th", { key: i }, c)))),
        h("tbody", null, members.map((m: any) => h("tr", { key: m._id, style: { cursor: "default" } },
          h("td", null, h("span", { className: "hi", style: { fontWeight: 600 } }, m.name)),
          h("td", { className: "muted mono", style: { fontSize: 12 } }, m.email),
          h("td", null, h(Badge, { kind: m.role === "admin" ? "accent" : "" }, m.role), m.invitationPending && h("span", { className: "dim", style: { marginLeft: 8, fontSize: 11 } }, m.invitationExpiresAt <= Date.now() ? "Invitation expired" : "Invitation pending")))))));
  }

  // Live tracked-drive management — stop tracking a drive (removes it from the
  // DriveOS catalog only; never touches the actual disk).
  function DriveSettings({ toast }: ScreenProps) {
    const drives = useQuery(api.drives.list) || [];
    const removeDrive = useMutation(api.drives.remove);
    const [busyId, setBusyId] = React.useState<any>(null);

    const onRemove = async (d: any) => {
      if (busyId) return;
      if (!window.confirm(`Stop tracking "${d.label}"? This removes it from DriveOS (the actual files on disk are NOT deleted).`)) return;
      setBusyId(d._id);
      try {
        const r = await removeDrive({ driveId: d._id });
        toast(r.removed ? `Stopped tracking ${d.label}` : "Drive not found", r.removed ? "ok" : "warn");
      } catch (err: any) {
        toast(err?.data || err?.message || "Could not remove drive", "alert", "risk");
      } finally {
        setBusyId(null);
      }
    };

    return h(Panel, { title: "Tracked Drives", desc: "Drives and folders DriveOS is cataloging. Removing one only clears its metadata — it never deletes files on disk." },
      drives.length === 0
        ? h("div", { className: "empty", style: { padding: "24px 0" } }, h("div", { className: "muted" }, "No drives tracked yet."))
        : h("div", { style: { display: "flex", flexDirection: "column", gap: 10 } }, drives.map((d: any) =>
            h("div", { key: d._id, className: "spread", style: { padding: "13px 15px", borderRadius: "var(--r)", background: "var(--bg-surface)", border: "1px solid var(--line)" } },
              h("div", { className: "row", style: { gap: 12 } },
                h("div", { style: { width: 36, height: 36, borderRadius: 9, display: "grid", placeItems: "center", flexShrink: 0, background: "var(--bg-panel-2)", color: d.tier === "cloud" ? "var(--cloud)" : "var(--tx-mut)" } }, h(Icon, { name: d.tier === "cloud" ? "cloud" : "hdd", size: 17 })),
                h("div", null,
                  h("div", { className: "hi", style: { fontWeight: 600, fontSize: 13 } }, d.label),
                  h("div", { className: "muted mono", style: { fontSize: 11 } }, (d.tier || "hot") + " · " + (d.mountPath || "")))),
              h("button", { className: "btn sm danger", disabled: busyId === d._id, onClick: () => onRemove(d) }, h(Icon, { name: "trash", size: 13 }), busyId === d._id ? "Removing…" : "Stop tracking")))));
  }

  function AgentSettings({ toast }: ScreenProps) {
    const context = useQuery(api.tenants.currentContext);
    const canManage = ["admin", "producer", "editor", "assistant_editor"].includes(context?.member.role || "");
    const machines = useQuery(api.drives.listMachines) || [];
    const issueToken = useMutation(api.agentAuth.issueMachineToken);
    const revokeToken = useMutation(api.agentAuth.revokeMachineToken);
    const removeMachine = useMutation(api.agentAuth.removeMachine);
    const [adding, setAdding] = React.useState(false);
    const [newName, setNewName] = React.useState("");
    const [issued, setIssued] = React.useState<{ token: string; machineName: string } | null>(null);
    const [busy, setBusy] = React.useState(false);
    const [removal, setRemoval] = React.useState<{ machine: any; blockers?: MachineRemovalBlockers } | null>(null);
    const [removeBusy, setRemoveBusy] = React.useState(false);

    const convexUrl = process.env.NEXT_PUBLIC_CONVEX_URL || "";

    const onIssue = async (machineName: string) => {
      if (busy || !machineName.trim()) return;
      setBusy(true);
      try {
        const res = await issueToken({ machineName: machineName.trim() });
        setIssued({ token: res.token, machineName: res.machineName });
        setAdding(false);
        setNewName("");
      } catch (err: any) {
        toast(err?.data || err?.message || "Could not issue token", "alert", "risk");
      } finally {
        setBusy(false);
      }
    };

    const onRevoke = async (machineId: string) => {
      try {
        await revokeToken({ machineId });
        toast("Token revoked", "shield", "warn");
      } catch (err: any) {
        toast(err?.data || err?.message || "Could not revoke", "alert", "risk");
      }
    };

    const onConfirmRemove = async () => {
      if (removeBusy || !removal) return;
      const machine = removal.machine;
      setRemoveBusy(true);
      try {
        const result = await removeMachine({ machineId: machine._id });
        if (result.removed) {
          toast(`Removed ${result.machineName}`, "trash", "ok");
          setRemoval(null);
        } else {
          setRemoval({ machine, blockers: result.blockers });
        }
      } catch (err: any) {
        // The web app deploys before the backend; an older server has no removeMachine.
        const missing = /Could not find public function/i.test(String(err?.message || ""));
        toast(missing ? "Removing machines isn't available on this workspace's server yet." : err?.data || err?.message || "Could not remove machine", "alert", "risk");
        setRemoval(null);
      } finally {
        setRemoveBusy(false);
      }
    };

    return h(Panel, {
      title: "Machines / Agents",
      desc: "Local agents that scan and watch drives. Metadata only — no media is uploaded.",
      action: canManage && h("button", { className: "btn sm primary", onClick: () => { setAdding(true); setNewName(""); } }, h(Icon, { name: "plus", size: 14 }), "Add machine"),
    },
      // Add-machine inline form
      adding && canManage && h("div", { style: { padding: "14px 15px", borderRadius: "var(--r)", background: "var(--bg-surface)", border: "1px solid var(--accent-line)", marginBottom: 12 } },
        h("div", { className: "field-label", style: { marginBottom: 6 } }, "Machine name (e.g. Editing-Bay-1)"),
        h("div", { className: "row", style: { gap: 9 } },
          h("input", { className: "input", style: { flex: 1 }, value: newName, autoFocus: true, placeholder: "Editing-Bay-1",
            onChange: (e: React.ChangeEvent<HTMLInputElement>) => setNewName(e.target.value),
            onKeyDown: (e: React.KeyboardEvent) => { if (e.key === "Enter") onIssue(newName); } }),
          h("button", { className: "btn primary", disabled: busy || !newName.trim(), onClick: () => onIssue(newName) }, busy ? "…" : "Issue token"),
          h("button", { className: "btn ghost", onClick: () => setAdding(false) }, "Cancel"))),

      // Machine list
      machines.length === 0 && !adding
        ? h("div", { className: "empty", style: { padding: "30px 0" } }, h("div", { className: "empty-ico" }, h(Icon, { name: "cpu", size: 22 })), h("h3", null, "No machines yet"), h("div", { className: "muted" }, canManage ? "Add a machine to generate a connect token for the desktop app." : "A workspace administrator or editor can connect machines."))
        : h("div", { style: { display: "flex", flexDirection: "column", gap: 10 } }, machines.map((a: any) => {
            const online = a.status === "online";
            return h("div", { key: a._id, className: "spread", style: { padding: "13px 15px", borderRadius: "var(--r)", background: "var(--bg-surface)", border: "1px solid var(--line)" } },
              h("div", { className: "row", style: { gap: 12 } },
                h("div", { style: { width: 36, height: 36, borderRadius: 9, display: "grid", placeItems: "center", flexShrink: 0, background: online ? "var(--ok-soft)" : "var(--bg-panel-2)", color: online ? "var(--ok)" : "var(--tx-dim)" } }, h(Icon, { name: "cpu", size: 17 })),
                h("div", null,
                  h("div", { className: "hi mono", style: { fontWeight: 600, fontSize: 13 } }, a.name),
                  h("div", { className: "muted", style: { fontSize: 11.5 } }, (a.platform && a.platform !== "pending" ? a.platform + " · " : "") + (a.authTokenHash ? "token active" : "no token")))),
              h("div", { className: "row", style: { gap: 8 } },
                a.agentVersion && a.agentVersion !== "pending" && h("span", { className: "mono dim", style: { fontSize: 11 } }, "v" + a.agentVersion),
                h(StatusBadge, { status: a.status }),
                canManage && h("button", { className: "btn sm", title: "Re-issue a new connect token", onClick: () => onIssue(a.name) }, h(Icon, { name: "rotate", size: 13 }), "Token"),
                canManage && a.authTokenHash && h("button", { className: "btn sm ghost icon", title: "Revoke token", onClick: () => onRevoke(a._id) }, h(Icon, { name: "lock", size: 14 })),
                canManage && h("button", { className: "btn sm ghost icon", title: "Remove machine", "aria-label": `Remove ${a.name}`, onClick: () => setRemoval({ machine: a }) }, h(Icon, { name: "trash", size: 14 }))));
          })),

      // One-time token modal
      issued && h(TokenModal, { issued, convexUrl, toast, onClose: () => setIssued(null) }),

      // Remove-machine confirmation, or what still blocks removal
      removal && h(RemoveMachineModal, { machine: removal.machine, blockers: removal.blockers, busy: removeBusy,
        onConfirm: onConfirmRemove, onClose: () => { if (!removeBusy) setRemoval(null); } }));
  }

  type MachineRemovalBlockers = { drives: number; jobs: number; quarantined: number };

  function RemoveMachineModal({ machine, blockers, busy, onConfirm, onClose }: ScreenProps) {
    const p = { fontSize: 13, lineHeight: 1.55, margin: "0 0 10px" };
    if (blockers) {
      const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
      const count = (n: number, one: string, many: string) => `${n} ${plural(n, one, many)}`;
      const { drives, jobs, quarantined } = blockers;
      const lines = [
        drives > 0 && [count(drives, "tracked drive", "tracked drives"), `Stop tracking ${plural(drives, "it", "them")} in Settings → Tracked Drives.`],
        jobs > 0 && [count(jobs, "unfinished file operation", "unfinished file operations"), `Keep the agent connected until ${plural(jobs, "it finishes", "they finish")}.`],
        quarantined > 0 && [count(quarantined, "quarantined file", "quarantined files"), `Restore or permanently delete ${plural(quarantined, "it", "them")} on the Quarantine page while the agent is connected.`],
      ].filter(Boolean) as string[][];
      return h(Modal, { title: `Can't remove ${machine.name} yet`, subtitle: "These still depend on this machine.", icon: "alert", iconKind: "warn", onClose, width: 560,
        footer: [h("button", { key: "close", className: "btn", onClick: onClose }, "Close")] },
        h("ul", { style: { margin: "0 0 12px", paddingLeft: 18 } }, lines.map(([what, how]) =>
          h("li", { key: what, style: { fontSize: 13, lineHeight: 1.55, marginBottom: 6 } }, h("b", { className: "hi" }, what), ". ", how))),
        h("p", { className: "muted", style: { ...p, margin: 0 } }, "Order: finish file operations and quarantined files first. Then revoke this machine's token, because a connected agent adds a stopped drive back on its next sync. Then stop tracking its drives and remove the machine."));
    }
    return h(Modal, { title: `Remove ${machine.name}?`, subtitle: "This can't be undone. You can add a machine with the same name later.", icon: "trash", iconKind: "risk", onClose, width: 560,
      footer: [
        h("button", { key: "cancel", className: "btn ghost", disabled: busy, onClick: onClose }, "Cancel"),
        h("button", { key: "remove", className: "btn danger", disabled: busy, onClick: onConfirm }, busy ? "Removing…" : "Remove machine"),
      ] },
      h("p", { style: p }, "DriveOS deletes this machine and its connect token. If its agent is still running, it is disconnected on its next request."),
      h("p", { style: p }, "Files on the machine's disks are not touched. Scan history, job history and the audit log are kept."),
      h("p", { style: { ...p, margin: 0 } }, "Queued scans, manifests and folder setups for this machine are cancelled. Projects created on it are kept but lose their machine link."));
  }

  function TokenModal({ issued, convexUrl, toast, onClose }: ScreenProps) {
    const copy = async (text: string, label: string) => {
      try { await navigator.clipboard.writeText(text); toast(label + " copied", "copy", "ok"); } catch { toast("Copy failed", "alert", "risk"); }
    };
    const cmd = `driveos-agent connect --machine "${issued.machineName}" --token ${issued.token}` + (convexUrl ? ` --convex ${convexUrl}` : "");
    return h(Modal, { title: "Connect token for " + issued.machineName, subtitle: "Shown once — copy it now", icon: "shield", iconKind: "accent", onClose, width: 620, footer: [
      h("button", { key: "c", className: "btn", onClick: onClose }, "Done"),
    ] },
      h("div", { style: { padding: "13px 15px", borderRadius: "var(--r)", background: "var(--warn-soft)", border: "1px solid var(--warn-line)", marginBottom: 16, display: "flex", gap: 10 } },
        h(Icon, { name: "info", size: 17, style: { color: "var(--warn)", flexShrink: 0 } }),
        h("div", { style: { fontSize: 12.5, lineHeight: 1.5 } }, h("b", { className: "hi" }, "This token is shown only once. "), "Paste it into the DriveOS desktop app on that machine, or run the command below. Re-issue anytime if lost.")),

      h("div", { className: "eyebrow", style: { marginBottom: 6 } }, "Token"),
      h("div", { className: "row", style: { gap: 8, marginBottom: 16 } },
        h("input", { className: "input mono", readOnly: true, value: issued.token, style: { flex: 1, fontSize: 11.5 }, onFocus: (e: any) => e.target.select() }),
        h("button", { className: "btn", onClick: () => copy(issued.token, "Token") }, h(Icon, { name: "copy", size: 14 }), "Copy")),

      h("div", { className: "eyebrow", style: { marginBottom: 6 } }, "Or run on that machine"),
      h("div", { className: "row", style: { gap: 8 } },
        h("input", { className: "input mono", readOnly: true, value: cmd, style: { flex: 1, fontSize: 11 }, onFocus: (e: any) => e.target.select() }),
        h("button", { className: "btn", onClick: () => copy(cmd, "Command") }, h(Icon, { name: "copy", size: 14 }), "Copy")));
  }

  function TemplateSettings({ toast }: ScreenProps) {
    return h(Panel, { title: "Folder Templates", desc: "The built-in folder structure supported by the agent. Custom template editing is not available.", action: h("button", { className: "btn sm", disabled: true, title: "Custom templates are not supported yet" }, h(Icon, { name: "plus", size: 14 }), "New Template") },
      h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 } }, DB.templates.filter((t) => t.id !== "custom").map((t) =>
        h("div", { key: t.id, className: "spread", style: { padding: "14px 15px", borderRadius: "var(--r)", background: "var(--bg-surface)", border: "1px solid var(--line)" } },
          h("div", null, h("div", { className: "hi", style: { fontWeight: 600, fontSize: 13.5 } }, t.name), h("div", { className: "muted", style: { fontSize: 11.5, marginTop: 2 } }, t.desc), h("div", { className: "mono dim", style: { fontSize: 10.5, marginTop: 4 } }, t.folders + " folders")),
          h(Badge, { kind: "accent" }, "Built-in")))));
  }

  function RuleSettings({ toast }: ScreenProps) {
    const settings = useQuery(api.settings.get);
    const context = useQuery(api.tenants.currentContext);
    const saveSettings = useMutation(api.settings.update);
    const [rules, setRules] = React.useState({ rawKeep: true, proxyDelete: true, cacheDelete: true, finalKeep: true, licenseKeep: true });
    const [busy, setBusy] = React.useState(false);
    React.useEffect(() => { if (settings) setRules(settings.cleanupRules); }, [settings]);
    const canEdit = context?.member.role === "admin";
    const save = async () => {
      setBusy(true);
      try { await saveSettings({ cleanupRules: rules }); toast("Cleanup rules saved", "check", "ok"); }
      catch (error) { toast(error instanceof Error ? error.message : "Could not save rules", "alert", "risk"); }
      finally { setBusy(false); }
    };
    return h(Panel, { title: "Cleanup Rules", desc: "Saved workspace defaults control eligibility. Cleanup still requires an explicit approval." },
      ["RAW footage", "Final exports", "License and admin documents"].map(title => h(Row, { key: title, title: "Protect " + title, desc: "This protection cannot be disabled.", control: h(Badge, { kind: "ok", icon: "lock" }, "Always protected") })),
      h(Row, { title: "Allow proxy cleanup", desc: "Proxies may be offered for cleanup after delivery.", control: h(Toggle, { label: "Allow proxy cleanup", on: rules.proxyDelete, disabled: !settings || !canEdit || busy, onChange: (value: boolean) => setRules(r => ({ ...r, proxyDelete: value })) }) }),
      h(Row, { title: "Allow cache cleanup", desc: "Regenerable cache may be offered for approved cleanup.", control: h(Toggle, { label: "Allow cache cleanup", on: rules.cacheDelete, disabled: !settings || !canEdit || busy, onChange: (value: boolean) => setRules(r => ({ ...r, cacheDelete: value })) }) }),
      h("button", { className: "btn primary", style: { marginTop: 16 }, disabled: !settings || !canEdit || busy, onClick: save }, busy ? "Saving…" : "Save cleanup rules"));
  }

  function ClassifySettings() {
    const rules = [
      [".mov, .mxf, .braw, .r3d, .ari", "raw", "RAW Footage"],
      ["*_proxy.*, /05_PROXIES/", "proxy", "Proxies"],
      [".pek, .cfa, /06_RENDERS_CACHE/", "cache", "Cache / Renders"],
      ["/07_EXPORTS/, *_FINAL.*", "export", "Exports"],
      ["/STOCK_FOOTAGE/, /artgrid/", "stock", "Stock Footage"],
      [".wav, .aif, .mp3", "audio", "Audio"],
      [".aep, .psd, .ai, .prproj", "gfx", "Graphics / AE"],
    ];
    return h(Panel, { title: "File-Type Classification", desc: "Built-in extension and path rules. Custom rule editing is not available.", action: h("button", { className: "btn sm", disabled: true, title: "Custom classification rules are not supported yet" }, h(Icon, { name: "plus", size: 14 }), "Add Rule") },
      h("div", { style: { display: "flex", flexDirection: "column", gap: 9 } }, rules.map(([pat, key, label], i) =>
        h("div", { key: i, className: "spread", style: { padding: "12px 14px", borderRadius: "var(--r)", background: "var(--bg-surface)", border: "1px solid var(--line)" } },
          h("div", { className: "row", style: { gap: 11 } }, h("span", { style: { width: 9, height: 9, borderRadius: 2, background: getVar("var(--ft-" + key + ")"), flexShrink: 0 } }), h("span", { className: "hi", style: { fontWeight: 600, fontSize: 13, width: 130 } }, label), h("span", { className: "mono dim", style: { fontSize: 11.5 } }, pat)),
          h(Badge, null, "Built-in")))));
  }

  function CloudSettings({ toast }: ScreenProps) {
    const connections = useQuery(api.cloud.listConnections);
    return h(Panel, { title: "Cloud Integrations", desc: "Cloud account linking and sync are not available in this version." },
      connections === undefined ? h("p", { className: "muted" }, "Loading saved connections…") : connections.length === 0 ? h("p", { className: "muted" }, "No cloud provider connected.") : connections.map((connection: any) => h("div", { key: connection._id, className: "card card-pad", style: { marginBottom: 10 } }, h("b", null, connection.provider), h("div", { className: "muted" }, connection.accountEmail || connection.accountName || "Saved connection"), h(Badge, null, "Saved metadata; sync unavailable"))),
      h("button", { className: "btn", disabled: true, title: "Cloud linking is not available yet" }, h(Icon, { name: "plus", size: 15 }), "Connect another provider"));
  }

  function TierSettings() {
    return h(Panel, { title: "Storage Tiers", desc: "How drives are grouped and color-coded across DriveOS." },
      h("div", { style: { display: "flex", flexDirection: "column", gap: 11 } }, DB.tiers.map((t) =>
        h("div", { key: t.key, className: "spread", style: { padding: "14px 15px", borderRadius: "var(--r)", background: "var(--bg-surface)", border: "1px solid var(--line)" } },
          h("div", { className: "row", style: { gap: 12 } }, h("span", { style: { width: 12, height: 12, borderRadius: 3, background: getVar(t.color), flexShrink: 0 } }),
            h("div", null, h("div", { className: "hi", style: { fontWeight: 600, fontSize: 13.5 } }, ((TIER_META as Record<string, any>)[t.key]?.label || t.key) + " — " + t.label.split("— ")[1]), h("div", { className: "muted", style: { fontSize: 11.5 } }, t.desc))),
          h("div", { className: "row", style: { gap: 14 } }, h("span", { className: "mono dim", style: { fontSize: 11.5 } }, fmtTB(t.usedTB) + " / " + t.capTB + " TB"), h("div", { style: { width: 90 } }, h(Bar, { value: t.usedTB, max: t.capTB, kind: tierKind(pct(t.usedTB, t.capTB)), height: 6 })))))));
  }

  function SafeDeleteSettings({ toast }: ScreenProps) {
    const settings = useQuery(api.settings.get);
    const context = useQuery(api.tenants.currentContext);
    const saveSettings = useMutation(api.settings.update);
    const [days, setDays] = React.useState(14);
    const [busy, setBusy] = React.useState(false);
    React.useEffect(() => { if (settings) setDays(settings.retentionDays); }, [settings]);
    const canEdit = context?.member.role === "admin";
    const save = async () => {
      setBusy(true);
      try { await saveSettings({ retentionDays: days }); toast("Retention policy saved", "check", "ok"); }
      catch (error) { toast(error instanceof Error ? error.message : "Could not save retention", "alert", "risk"); }
      finally { setBusy(false); }
    };
    return h(Panel, { title: "Quarantine & Safe Delete", desc: "Retention is saved for new cleanup jobs. Existing quarantine items retain the deadline set when they were approved." },
      h(Row, { title: "Quarantine retention period", desc: "How long files stay restorable before they can be purged.", control: h("div", { className: "row", style: { gap: 12 } },
        h("input", { type: "range", "aria-label": "Quarantine retention period", min: 7, max: 90, step: 1, value: days, disabled: !settings || !canEdit || busy, onChange: (e: React.ChangeEvent<HTMLInputElement>) => setDays(+e.target.value), style: { width: 160, accentColor: getVar("var(--accent)") } }),
        h("span", { className: "mono hi", style: { fontWeight: 600, width: 60 } }, days + " days")) }),
      h(Row, { title: "Auto-quarantine safe categories", desc: "Automatic unapproved cleanup is not enabled. Approve individual or bulk recommendations explicitly.", control: h(Badge, null, "Off") }),
      h(Row, { title: "Require confirmation for permanent delete", desc: "The dashboard always requires typed confirmation before permanent deletion.", control: h(Badge, { kind: "ok", icon: "lock" }, "Always required") }),
      h("button", { className: "btn primary", style: { marginTop: 16 }, disabled: !settings || !canEdit || busy, onClick: save }, busy ? "Saving…" : "Save retention policy"),
      h("div", { style: { marginTop: 16, padding: "13px 15px", borderRadius: "var(--r)", background: "var(--risk-soft)", border: "1px solid var(--risk-line)", display: "flex", gap: 11 } },
        h(Icon, { name: "lock", size: 16, style: { color: "var(--risk)", flexShrink: 0, marginTop: 1 } }),
        h("div", { style: { fontSize: 12.5, color: "var(--tx)", lineHeight: 1.5 } }, h("b", { className: "hi" }, "Permanent deletion is irreversible. "), "Only admins can queue a purge. Empty expired targets past-deadline items; a per-file delete is an explicit early purge.")));
  }

  function NotifSettings() {
    return h(Panel, { title: "Notifications", desc: "Notification delivery and scheduled digests are not connected in this version." },
      h("p", { className: "muted", style: { fontSize: 13, lineHeight: 1.6 } }, "Storage warnings remain available in the dashboard. No email, push, or weekly digest subscriptions are active."));
  }

  function AuditSettings() {
    const exportCsv = () => {
      const rows = [["Date", "Time", "Actor", "Action", "Kind"], ...DB.audit.map(a => [a.date, a.time, a.who, a.action, a.kind])];
      downloadText("driveos-audit.csv", rows.map(row => row.map(csvCell).join(",")).join("\r\n"), "text/csv;charset=utf-8");
    };
    return h(Panel, { title: "Audit Log", desc: "Recorded quarantine, restore, scan, and configuration changes.", action: h("button", { className: "btn sm", disabled: DB.audit.length === 0, onClick: exportCsv }, h(Icon, { name: "download", size: 14 }), "Export CSV") },
      h("div", { style: { display: "flex", flexDirection: "column", gap: 0 } }, DB.audit.map((a, i) =>
        h("div", { key: i, className: "row", style: { gap: 13, padding: "12px 4px", borderBottom: i < DB.audit.length - 1 ? "1px solid var(--line-faint)" : "none" } },
          h("span", { className: "mono dim", style: { fontSize: 11, width: 70, flexShrink: 0 } }, a.date),
          h("span", { className: "mono dim", style: { fontSize: 11, width: 44, flexShrink: 0 } }, a.time),
          h("span", { style: { fontSize: 12.5, color: "var(--tx)" } }, h("b", { className: "hi" }, a.who), " — ", a.action)))));
  }

  


export { SettingsScreen };
