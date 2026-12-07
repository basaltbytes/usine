---
title: Grant member access
description: Enroll a member and grant a project or instance role.
---

Enroll a GitHub member and grant the role they need on a project or the instance.

## Prerequisites

- Instance admin access with full web pages enabled (`settings.web_pages: all`)
- The member's GitHub login

## Procedure

1. Open **Instance > Members** and add the member's GitHub login.
2. Select **Add binding** next to the member, enter a binding name, and select **Continue**.
3. Choose a project under **Scope** and select `viewer`, `operator`, or `maintainer` (or choose **Instance** for `admin`), then select **Save**.
4. Ask the member to sign in with GitHub.

You can also create role bindings from `<Project> > Settings > Access` (for project roles) or **Instance > Settings > Access** (for instance `admin`) using **New role binding**. Role binding pages open directly as forms; select **Edit as text** for the YAML format.

## Check the result

Confirm that the member sees the bound project and can use the actions permitted by their role. Newly enrolled members have no project access until a binding is added, and updated bindings apply on their next request.

Removing a member revokes their tokens and deletes their bindings; usine prevents removing the last member or last instance admin. See [Access reference](/reference/access/) for role permissions and local recovery.

## Members with a personal identity

When the instance acts on GitHub as your own account ([`github.identity: personal`](/guides/use-your-github-login/)), only that account signs in. **Instance > Members** then has no **Add member** form and says `This instance acts on GitHub as octocat, so only octocat can sign in. Create a GitHub App to add members.` Adding a member through the API fails with `Members can't be added while this instance acts on GitHub as octocat. Create a GitHub App to add members.` Removing that account fails too, with `This instance acts on GitHub as octocat, so octocat stays a member.`

Existing members keep their records and role bindings, and you can still edit bindings, except that a change that removes the instance admin access of your account fails with `This instance acts on GitHub as octocat, so octocat keeps instance admin access.` Other members' sessions and tokens are refused until you switch the instance back to a GitHub App, which also removes the member and binding that the personal identity added; see [Switch back to a GitHub App](/guides/use-your-github-login/#switch-back-to-a-github-app).
