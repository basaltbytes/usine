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
