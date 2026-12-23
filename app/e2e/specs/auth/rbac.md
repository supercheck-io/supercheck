# RBAC test plan

Tests: `tests/auth/rbac.spec.ts`, `tests/auth/tenant-isolation.spec.ts`. Role sessions come from `fixtures/roles.fixture.ts`.
Rules under test: `docs/content/docs/app/admin/roles-and-permissions.mdx`. Update both when a role's scope changes.

## Roles

| Role ID | Display name | Scope |
|---------|--------------|-------|
| `super_admin` | Super Admin | All organizations |
| `org_owner` | Org Owner | Full organization access, all projects |
| `org_admin` | Org Admin | Organization administration, all projects |
| `project_admin` | Project Admin | Full control of assigned projects |
| `project_editor` | Project Editor | Create and edit in assigned projects |
| `project_viewer` | Project Viewer | Read-only, all projects in the organization |

Fixtures and environment variables use the short names `editor` and `viewer`.

## Coverage

| ID | What the test verifies |
|----|------------------------|
| `AUTH-042` | Protected routes and `/super-admin` redirect signed-out users to `/sign-in` |
| `AUTH-020`, `021`, `023` | Viewer: no super admin panel, cannot create tests, can view runs |
| `AUTH-024`, `025` | Editor: can create tests, no super admin panel |
| `AUTH-026` | Project admin can list projects and sees an enabled Create test button |
| `AUTH-028` | Org admin reaches `/org-admin` (address only) |
| `AUTH-030` | Org owner reaches `/org-admin`, and `/billing` redirects to its subscription tab (address only) |
| `AUTH-031`, `032` | Super admin can open the panel, and the Organizations tab shows a table |
| (no ID) | Variables: viewer cannot add one; editor and project admin can open the form |
| (no ID) | API calls without a session are refused; an outsider cannot read another organization's project |
| (no ID) | A viewer reads across the organization, but cross-project changes are refused |

The super admin tests are skipped, with a warning, when `E2E_SUPER_ADMIN_EMAIL` and `E2E_SUPER_ADMIN_PASSWORD` are not set. Every other role is required.
