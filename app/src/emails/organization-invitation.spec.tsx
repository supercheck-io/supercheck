/** @jest-environment node */
import { renderToStaticMarkup } from "react-dom/server";
import { renderOrganizationInvitationEmail } from "@/lib/email-renderer";
import { MembersJoinedEmail, membersJoinedSubject } from "./members-joined";
import { OrganizationInvitationEmail, organizationInvitationSubject, type OrganizationInvitationEmailProps } from "./organization-invitation";

// Real @react-email/render needs a dynamic import Jest cannot run.
jest.mock("@react-email/render", () => {
  const { renderToStaticMarkup } = jest.requireActual("react-dom/server");
  return {
    plainTextSelectors: [],
    render: async (el: React.ReactElement, opts?: { plainText?: boolean }) =>
      opts?.plainText ? renderToStaticMarkup(el).replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'") : renderToStaticMarkup(el),
  };
});

const base: OrganizationInvitationEmailProps = {
  inviteUrl: "https://app.io/invite/i", organizationName: "Acme", role: "project_editor", projectNames: ["Storefront", "Checkout"],
  inviterName: "Priya Shah", inviterEmail: "priya@acme.io", expiresAt: new Date("2027-01-03T10:15:00Z"),
};
const html = (props: Partial<OrganizationInvitationEmailProps> = {}) => renderToStaticMarkup(<OrganizationInvitationEmail {...base} {...props} />);
const words = (markup: string) => markup.replace(/<head>[\s\S]*?<\/head>/, "").replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
const hrefs = (markup: string) => [...new Set([...markup.matchAll(/href="([^"]*)"/g)].map((match) => match[1]))];

it.each([
  ["org_admin", "Organization admin. You can manage members, projects and settings, and create, edit and delete in every project.", "Project access All projects "],
  ["project_admin", "Project admin. You can create, edit and delete in Storefront and Checkout, and manage project settings and members there.", "Project access Storefront and Checkout. Other projects stay hidden."],
  ["project_editor", "Project editor. You can create and edit in Storefront and Checkout.", "Project access Storefront and Checkout. Other projects stay hidden."],
  ["project_viewer", "Project viewer. You can see every project, but not change anything.", "Project access All projects, read only"],
])("tells a %s what they can do and where", (role, can, access) => {
  const text = words(html({ role }));
  expect(text).toContain(can);
  expect(text).toContain(access);
});

describe("on-call in the role sentence", () => {
  it.each([
    ["org_admin", "create, edit and delete in every project, and be put on call.", "and create, edit and delete in every project."],
    ["project_admin", "manage project settings and members there, and be put on call for them.", "and manage project settings and members there."],
    ["project_editor", "You can create and edit in Storefront and Checkout, and be put on call for them.", "You can create and edit in Storefront and Checkout."],
    ["project_viewer", "You can see every project, but not change anything or be put on call.", "You can see every project, but not change anything."],
  ])("says it to a %s only where there is on-call, in HTML and plain text", async (role, withIt, without) => {
    const read = async (onCall?: boolean) => {
      const email = await renderOrganizationInvitationEmail({ ...base, role, onCall });
      return [words(email.html), email.text.replace(/\s+/g, " ")];
    };
    for (const text of await read(true)) expect(text).toContain(withIt);
    for (const onCall of [false, undefined]) {
      for (const text of await read(onCall)) {
        expect(text).toContain(without);
        expect(text).not.toContain("on call");
      }
    }
  });

  it("says \"it\" for one project", () => {
    expect(words(html({ onCall: true, projectNames: ["Storefront"] }))).toContain("create and edit in Storefront, and be put on call for it.");
  });
});

it("says who invited them, and when it expires", () => {
  const text = words(html());
  expect(text).toContain("Priya Shah (priya@acme.io) invited you to join Acme on Supercheck.");
  expect(text).toContain("This invitation expires on Sun, 03 Jan 2027 10:15:00 UTC");
  expect(organizationInvitationSubject(base)).toBe("Priya Shah invited you to Acme on Supercheck");
});

it("still reads well without the inviter's name", () => {
  expect(organizationInvitationSubject({ ...base, inviterName: "https://evil.com" })).toBe("You're invited to Acme on Supercheck");
  expect(words(html({ inviterName: null }))).toContain("priya@acme.io invited you to join Acme on Supercheck.");
  expect(words(html({ inviterName: null, inviterEmail: null }))).toContain("You're invited to join Acme on Supercheck.");
});

it("words the reminder as one", () => {
  expect(organizationInvitationSubject({ ...base, reminder: true })).toBe("Reminder: Priya Shah invited you to Acme on Supercheck");
  expect(words(html({ reminder: true }))).toContain("You have not answered yet, and the invitation expires soon.");
  expect(words(html())).not.toContain("not answered");
});

it("lists only the first projects of a long list", () => {
  expect(words(html({ projectNames: Array.from({ length: 50 }, (_, i) => `P${i}`) }))).toContain("P0, P1, P2, P3, P4 and 45 more");
});

const HOSTILE = 'Hi\r\nBcc: x@evil.com https://evil.com/a <a href="https://evil.com">click</a> evil.com \u202Egpj ' + "long ".repeat(100);

it("lets no typed name add a link, a line or markup", () => {
  const known = hrefs(html());
  for (const markup of [
    html({ inviterName: HOSTILE, organizationName: HOSTILE, projectNames: [HOSTILE, "https://evil.com"] }),
    // On its own a URL became a link in the details table.
    html({ organizationName: "https://evil.com", role: "org_admin" }),
  ]) {
    expect(hrefs(markup)).toEqual(known);
    expect(markup).not.toMatch(/evil\.com|\u202E/);
  }
  const members = [{ name: HOSTILE, email: "a@x.io", role: "project_viewer" }];
  const joined = renderToStaticMarkup(<MembersJoinedEmail organizationName={HOSTILE} members={members} membersUrl="https://app.io/m" />);
  expect(joined).not.toMatch(/evil\.com|\u202E/);
  for (const subject of [
    organizationInvitationSubject({ inviterName: HOSTILE, organizationName: HOSTILE }),
    membersJoinedSubject({ organizationName: HOSTILE, members }),
  ]) {
    expect(subject).not.toMatch(/[\r\n]|evil\.com|\u202E/);
    expect(subject.length).toBeLessThan(170);
  }
});

describe("members joined", () => {
  const people = (count: number) => Array.from({ length: count }, (_, i) => ({ name: `Person ${i}`, email: `p${i}@x.io`, role: "project_viewer" }));
  const joined = (count: number) => words(renderToStaticMarkup(<MembersJoinedEmail organizationName="Acme" members={people(count)} membersUrl="https://app.io/m" />));

  it("names one person in the subject and counts several", () => {
    expect(membersJoinedSubject({ organizationName: "Acme", members: people(1) })).toBe("[Supercheck] Person 0 joined Acme");
    expect(membersJoinedSubject({ organizationName: "Acme", members: people(3) })).toBe("[Supercheck] 3 people joined Acme");
    expect(joined(1)).toContain("Person 0 p0@x.io, Project viewer");
  });

  it("lists ten people at most", () => {
    expect(joined(12)).toContain("Person 9");
    expect(joined(12)).not.toContain("Person 10");
    expect(joined(12)).toContain("2 more");
  });
});
