# Changelog

Notable changes to Supercheck. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The CLI is versioned separately; see [cli/CHANGELOG.md](cli/CHANGELOG.md). Prerelease builds (`-canary.N`) are not listed.

<!-- markdownlint-configure-file {"MD024": {"siblings_only": true}} -->

## [Unreleased]

### Added

- **What broke in a failed run.** The page of a failed run now names the first test that failed and how many did, why, the line in its script and whether it passed the time before. It links to the job's open incident and has **Open test** and **Run again**.
- **On-call.** Page the right person when an incident needs someone, and the next one when nobody acknowledges it. Schedules are shared across your organization, so every project can use the same rotation, while each project keeps its own escalation policies. Each project chooses which severities page someone. When one outage opens many incidents, each person is paged once for all of them. A check that keeps failing and passing does not ring the same person each time, and still reaches the next one when nobody acknowledges. When an acknowledged incident stays open, the person who took it is asked if they are still working on it, and paging starts again if nobody answers. The role picker says which roles can be on call. Before you change someone's access or remove them, you see which schedules would stop paging them, and they get an email if they were on call. On-call is available in the app, the `supercheck on-call` commands and MCP.
- **Set up on-call in one form.** Pick who takes turns, when the turn changes and how long to wait for an answer, then send a test page. If the person on call does not answer, the next person in turn is paged. With one person, they are paged again until someone acknowledges, up to 10 pages. You can use that step in your own escalation policies too.
- **See who will be paged.** The alert settings of a monitor or job now say who its incidents page first, or why nobody is paged. **Severity** shows which level **Auto** gives.
- **When it fails, on a monitor's page.** One line now says which channels a failure tells, which incident it opens, who is on call now and next, and which service and status pages use the monitor.
- **See why nobody was paged.** When an incident pages nobody, its **Paging** card now says why, for example because its severity is not paged or no escalation policy covers it. The mobile app, `supercheck incident paging`, the API and MCP say the same.
- **Runbook link.** Add the address of your fix-it steps to a monitor or job, under **Advanced** in its alert settings. **Open runbook** then appears in alerts, on-call pages and on the incident.
- **Setup emails.** When you sign up for a Supercheck Cloud trial, you can turn off setup reminders and tips.
- **Next steps for a new project.** The home page of a new project now shows four steps: send a test alert, invite your team, set up on-call and publish a status page. Each ticks itself when it is really done.
- **Choose your status page's address.** Pick the name in front of the domain, such as `acme-status.supercheck.io`, when you create a page or later in **Settings**. Links you already shared keep working.
- **Delete your account.** On Supercheck Cloud, under **Account**, you can now delete your own account. You see first which organizations would go with it.
- **Check now on a monitor's page.** Run a check without waiting for the schedule, for example after a fix. When an incident is already open for the monitor, the page shows it, with who has it, in place of **Declare incident**.
- **Check a monitor from the API.** `POST /api/monitors/{id}/check` runs a check at once, outside the schedule. With an API key on Supercheck Cloud, it runs at most as often as your plan lets a monitor run.
- **Link a status page post to an incident.** `POST /api/status-pages/{id}/incidents` accepts `sreIncidentId`, so the post shows on the incident your team is working on.
- **Monitors without a recent check.** The monitor list and the monitor page now say so when a running monitor has had no check for three intervals, and at least 15 minutes. Its status can be old then.
- **Inviting several people.** **Invite Member** now takes several email addresses at once, with one role for all of them, and shows the result for each. On Supercheck Cloud it also shows how many member seats are used before you send.
- **System status link.** On Supercheck Cloud, the **Help** menu at the bottom of the sidebar links to the Supercheck system status page, so you can check whether Supercheck itself has an incident.
- **Transferring an organization.** An owner can now make another member the owner, from **Organization actions → Transfer ownership**. The previous owner becomes an Org Admin and can then leave. The plan and billing stay the same.
- **Last 24 hours in the monitor list.** Each monitor now shows one bar per hour and its uptime, so you can see which ones had trouble without opening them. Hide the column under **View**.
- **Search by name.** Type two or more letters in **Search** (Cmd+K or Ctrl+K) to find open incidents, monitors, tests, jobs, services, status pages, requirements and on-call schedules. Monitors are also found by their address.
- **Last result on the Tests list.** A new column shows whether each test passed or failed the last time a job or monitor ran it, and how long ago. It opens that run, names the jobs that use the test, and says **Not scheduled** when nothing runs it.
- **Health on the Services list.** A new column shows how each service is doing now, in the same words as the Command Center. **Active** is no longer green, because it only says that a service is in use.

### Changed

- **Plainer words.** The Incidents page says when nothing is open, job schedules read like **Daily at 09:00 and 17:00 UTC**, a requirement without a test says **No test yet**, and buttons and titles use one style, such as **Create job**.
- **Keyboard and screen readers.** Monitors, requirements and a job's tests open from the list with **Enter**, a file variable can be added without a mouse, and menus, locations and form errors have names a screen reader can say. **Enter** in the tag search now picks the highlighted tag; choose **Create tag** to add a new one with a similar name.
- **Typed forms ask first.** The variable, status update, component, integration and service forms now ask before **Escape** or a click outside drops what you typed.
- **One name for each thing.** What the app called connectors are now **Integrations**, and the assistant is **Copilot** on every screen.
- **New monitors tell someone from the start.** The new monitor form now has alerts switched on, for failure and recovery, to your project's channels. A **When it fails** line says who is told, which incident opens and who is paged. **Create monitor** saves from the first step, and new monitors check every 5 minutes (Playwright monitors every 30; heartbeat monitors keep their own schedule). Existing monitors stay as they are.
- **From a test to a schedule.** After you save a new test, the Tests list offers to run it on a schedule or use it as a monitor. The job form opens with the test, a title and a daily schedule filled in, and **Create job** saves from the first step. The schedule is also shown in your own time zone. New jobs start with alerts switched on, and **When it fails** says who is told. Existing jobs stay as they are.
- **Shorter monitor and alert forms.** A new monitor needs an address and an interval. Everything else is under **Advanced**, which says in one line what is set. Without a title, the monitor is named after the host of its address. Alert settings now ask who is told, whether to open an incident and who is paged.
- **New monitors alert after 2 failures.** Monitors you create in the app now start with a failure threshold of 2, so a short blip does not alert or page anyone. The alert comes one check later. You can still pick 1. Heartbeat monitors still alert after the first missed ping. Existing monitors, and monitors created through the API, CLI or config-as-code, stay as they are.
- **Command Center.** The home page now answers one question first: does something need you right now? Its top line shows the worst open incident with who was paged and who is next, and you can acknowledge it there. Below are other open problems, your services with 30-day uptime, who is on call, status page reminders and what was fixed recently. It refreshes every 30 seconds and says so when it is not live. It replaces the dashboard and its charts: job trends are on **Runs**, minutes on **Subscription**, and requirements coverage is now on **Requirements**.
- **Your first website in one form.** After sign-up you enter a website address and an alert email, and see the first result with its response time. If the check fails, the page says what it means and what you can do. This replaces the longer project setup, its **Setup guide** and the focus question. Setup you did not finish opens the new form with your address filled in, and finished projects stay as they are.
- **Joining a team.** An invitation page now names who invited you, what your role can do and which projects you get. After you accept, one short screen says what you can do, whether you can be on call and where to start.
- **Invitation emails.** An invitation now says who invited you, what your role can do, including whether you can be put on call, which projects you get and the date it expires. If you have not answered, you get one reminder about 2 days before that date. When people join, the person who invited them gets an email.
- **Declining an invitation.** **Decline** now ends the invitation and frees its seat at once. The Members page shows it as **Declined**, and you can invite the same address again.
- **Help on every main page.** Monitors, Tests, Jobs, Runs, Incidents, Services, Status Pages, Variables and On-call now say in one sentence what they are for. An info icon beside the title explains what the page leads to and what to do first. If you can't create something, the empty page says who can.
- **Trial emails match your account.** The emails near the end of a trial now name the monitors and status pages affected, and no longer say anything is paused when you have not set any up.
- **Ask Copilot on incidents.** **Ask Copilot** is now a button at the top of an incident instead of an entry in the **...** menu.
- **When AI does not start.** An incident now says on its **Summary** card why AI did not start automatically, for example because too many runs were in progress. Incidents you declare yourself record the reason too.
- **Jobs with an empty test.** A job with several tests now fails, and names the test, when one of the scripts is empty or has no `test()` in it. It used to pass without running that test.
- **SSL Check needs `https://`.** The API, CLI and config-as-code now refuse to turn **SSL Check** on for an `http://` target, where it never ran. Monitors already saved that way can still be edited. If someone else changes the target or **SSL Check** while you save, you are asked to reload and try again.
- **Maintenance windows in the past.** The API, CLI, MCP and Copilot now refuse a one-off maintenance window that started more than 5 minutes ago, as the app already did. `--start now` in the CLI still works.
- **SSL expiry alerts.** Turning **SSL Check** on while editing a monitor now also turns on its certificate expiry alert, even if you save without opening **Alerts**.
- **Editing a monitor.** Saving from **Alerts** or **Location Settings** now also saves changes you made in the form, instead of dropping them.
- **Subscriber notifications.** You can send subscriber notifications from a status page up to 20 times in 10 minutes. Past that you can still post without notifying them. Automatic outage and maintenance notices are not limited.
- **Faster monitor results and dashboard.** The results list on a monitor page and the dashboard stay fast for monitors with a long history.
- **Faster jobs list.** The jobs list no longer slows down as jobs collect runs.
- **Job run retention.** Expired job runs are now cleaned up every hour, so organizations with many runs no longer fall far behind the plan's retention.
- **Stored response headers.** Each check now stores up to 1,024 characters of response headers. Longer values are cut and end with `[TRUNCATED]`.
- **Runs during an outage.** On Supercheck Cloud, a test, job, load test or synthetic check that an outage or restart on our side cut off no longer uses your allowance and is not billed.
- **Evidence briefs during a trial.** Generating an evidence brief needs a paid plan, as the documentation says. During a free trial it was still possible on an incident that already showed a conclusion.
- **Stricter API and MCP input.** Fields and arguments that Supercheck does not know are now refused with a clear error instead of being ignored. This covers MCP tool arguments, new maintenance windows and incidents, and heartbeat settings. Unknown filter values for requirements, and status page languages that are not available, are refused too.
- **Maintenance window targets.** Listing monitors or services on a window that covers the whole project is now an error. The list used to be ignored, so alerts were muted for every monitor.
- **Ports Supercheck Cloud cannot reach.** A new monitor on port 2379, 2380, 6443, 9100, 9345, 10250 or 10255 is now refused on Supercheck Cloud. It would always have been reported as down.
- **Names and passwords.** The rules for a new password (8 to 128 characters with an uppercase letter, a lowercase letter and a number) now also apply when it is set through the API, and sign-up says at once what is missing. Names can use letters of any language, but no web addresses. Existing passwords and names keep working.
- **Status pages load faster.** A public status page with many monitors and locations reads its 90 days of history with far less work.

### Fixed

- **Resuming a monitor.** A resumed monitor now waits for its first check. It no longer shows its result from before the pause, or a warning that checks stopped, in the app and on status pages. This also applies when you resume it from the CLI or the API.
- **Lower role in one project.** When a member has a lower role in one project than in the organization, adding or removing other projects for them no longer raises it.
- **First message of an incident.** If Supercheck restarted at the moment an incident opened, the message about it was sometimes never sent. It now goes out about two minutes later, once.
- **Secrets in very large report files.** A text file over 20 MB in a report was stored without hiding secret values. A short note is now stored in its place. Text attachments with other extensions, such as `.csv`, are now checked too.
- **Suspended people and incidents.** Someone whose account is suspended can no longer be given an incident, and gets no incident emails. An escalation to them shows on the timeline as not sent.
- **Recurring maintenance on status pages.** Later dates of a recurring maintenance window are now always posted to its status pages, even if creating the window was interrupted.
- **Switching escalation on.** Open incidents that are already past the time you set are no longer all escalated at once. Newer ones follow the setting.
- **Evidence for AI investigations.** AI triage, investigations and evidence briefs now start from the failed check or run that raised the alert. When the check had already recovered, they could see only the later passes.
- **AI triage after a reopen.** Triage of a reopened incident now looks at the checks and runs of the new outage. It could work from those of the earlier one.
- **Long AI answers.** When an AI Fix or AI Create answer is too long and gets cut, you now see that reason. A cut AI analysis keeps its text and ends with a note.
- **Google Cloud latency metrics.** Metrics such as request latency now show their mean values in evidence. They used to show only how many points there were. Update the Private Agent to get this fix.
- **New Relic connector.** An answer from New Relic without a result is now shown as an error, not as "nothing found". Update the Private Agent to get this fix.
- **Unexpected answers from integrations.** When GitHub, GitLab, Jira, Confluence, Notion, PagerDuty, Sentry, Datadog or Jaeger answers with something else, such as a sign-in page, the search and the connection test now show an error, not "nothing found". Update the Private Agent to get this fix.
- **More exact evidence.** New Relic statistics over spans now show their values, failed Tempo traces are marked as failed, and Elasticsearch logs with numeric times show the right time. A saved diagnostic query now looks at the time of the incident. Update the Private Agent to get this fix.
- **AI answers with small faults.** One odd item no longer makes you lose a requirement found in a document, or all suggestions during project setup. A script or report that the AI service filtered half way now ends with an error instead of looking complete.
- **Access of former members.** Leaving an organization, or being removed from it, now revokes your CLI tokens and disconnects your AI apps there. They used to work again when you were invited back. If you join again, create new tokens and connect your apps again.
- **Installer network check.** `install.sh` now checks Docker Hub, where PostgreSQL, Redis and Traefik come from, before it changes anything. It no longer stops when it cannot reach the download servers of Docker or K3s that are already installed. The guides now say that an external PostgreSQL must be version 18 or later.
- **Monitors that expect a redirect.** A monitor that accepts only redirect codes, such as `301,302`, now checks the redirect itself. It used to follow it and report the site as down. A monitor that also accepts a 2xx code still follows redirects.
- **Keyword checks.** Pages that are not in UTF-8 are now read in their own character set, so words with accents or in other alphabets are found. This also works when only the page itself names its character set.
- **Job status.** A job whose run failed before it could start now shows **Failed** in the jobs list. It kept its earlier result, such as **Passed**.
- **Cancelled job runs.** A run that is cancelled or interrupted no longer turns the job's status to **Error**. The job keeps the result of the last run that finished.
- **Heartbeat schedules.** When a heartbeat with a cron schedule misses a ping, the alert now names that schedule. It named the longest gap of the schedule, such as "3 days" for a job that runs on weekdays.
- **Redirects with accents.** A redirect to an address with letters such as `é`, which the server sends as they are, is now followed to the right page. The monitor got a 404 and was shown as down.
- **Request body.** A monitor now sends the body exactly as you typed it.
- **Tests marked `test.fail()`.** Such a test now counts as passed when it fails as expected, and as failed when it does not.
- **Connector keys.** When you change a connector's server, or its tools were discovered again while you were choosing them, you are asked to allow the tools again. Jobs waiting for the old server are stopped. Changing only the key keeps a custom header name.
- **Channels in use.** A notification channel that an incident or on-call policy uses can no longer be deleted by accident.
- **On-call setup says what really happens.** After **Send test page** it now says that the page is on its way and when to expect it, not that it was sent. It no longer tells people to sign in to the phone app, which is not in the app stores yet. A self-hosted server now also warns when only email can reach the person on call.
- **New projects in the switcher.** A project you create or rename now shows in the project switcher right away, without a reload.
- **Files in TypeScript tests.** A TypeScript test that puts the name of a file variable together, such as `getFile('USERS_' + region)`, now finds the file. It failed because the file was missing.
- **Your own line numbers.** Playwright reports and k6 errors now show the lines of the script you wrote. They used to be about 140 lines too high.
- **Unsaved changes.** The job and monitor edit pages, the post-mortem and the command palette now ask before they drop what you typed. A job run that ends while you edit the job no longer resets the form.
- **Job setup steps.** Going back from **Alert Settings** keeps the title, schedule and tests. **Select Tests** also keeps tests you ticked before a second search.
- **Jobs without a description.** You can now edit the schedule, tests and alerts of a job that the CLI or API created without a description.
- **Keyword check.** A new HTTP or website monitor now expects the keyword to be present, as the form suggests. It used to expect it to be absent, so a healthy page was shown as down. Check monitors you created with a keyword.
- **Two people editing one variable.** When one person changes a variable's value while another marks it as a secret, the new value is now always stored encrypted, and neither change is lost.
- **Runs during a short database problem.** A run now waits and tries again. It could start without its variables, or say its test did not exist.
- **Heartbeat pings.** During a short problem on our side a ping is now answered within seconds. It could wait until your job gave up.
- **Secrets in AI answers.** More kinds of keys, tokens and private links are removed before incident data reaches the AI or is shown.
- **Overage cap notice after a plan ended.** An organization whose subscription has ended no longer sees **Overage cap reached** for usage of the old plan.
- **AI confidence.** An investigation shows a confidence rating only when the AI gave a complete answer.
- **Reopened incidents.** An investigation started before an incident was reopened no longer sets its cause.
- **Saved investigation reports.** **Save report snapshot** now includes the evidence that the conclusion cites when an earlier triage, brief or investigation had collected it. That evidence was missing.
- **Execution minutes.** Time a run spends waiting for our infrastructure is no longer counted.
- **Spending alerts.** After you change a spending cap, its alerts are sent again for the new amount in the same period.
- **Two incidents for one job.** A job that is already part of an open incident no longer opens a second one when it fails for another reason.
- **Incidents that stayed open.** An incident you opened from an alert now ends when its last check recovers or is deleted. Reminders pause while every check behind the incident is paused.
- **Ended maintenance.** Moving the start of a repeating window you ended no longer starts it again, and renaming a window no longer skips a repeat that has just begun.
- **No on-call page during maintenance.** An incident with one check in maintenance and another that you paused, disabled or deleted no longer pages the person on call while the maintenance lasts.
- **Cut-off AI answers.** When the AI service fails halfway, the app now says so instead of showing the part it got as finished. A failed **AI Create** can no longer empty the editor.
- **Duplicate imports.** A script that imports the same name twice now gets that reason. It used to say "Validation service error".
- **Requirement coverage.** Coverage updates when a linked test or job is deleted or a job's tests change, and a test that never ran no longer counts as passed.
- **Location limits.** A project limited to one location keeps the limit when that location is switched off. It used to change to all locations.
- **Run charts.** Daily run counts use your own time zone, as the other charts do.
- **Failed deliveries.** The notification history now shows why a delivery failed.
- **Webhook subscriptions.** A webhook that still has to be verified is no longer announced as subscribed.
- **Status page feed.** An outage that is still going on stays in the RSS feed, however many newer updates there are.
- **Lists.** Priority sorts by importance and incident age by the time shown. On phones, names are no longer cut to a few letters.
- **Reports.** The full-screen button no longer covers the report's own controls.
- **Job runs in lists.** A run appears as soon as its job starts, and long queues show every run's status.
- **Status of a test you run.** Running a saved test from the editor or the API no longer shows the run as queued after it has started.
- **Incident escalation.** Escalations and reminders now go out even if a send is interrupted halfway, so an unacknowledged incident is no longer left without its escalation. On rare occasions the same message can arrive twice. Escalations are also no longer limited to 30 per hour when many incidents open at once.
- **Pages that stayed open.** When a monitor recovers, its page in PagerDuty, Jira Service Management, Splunk On-Call, Better Stack or incident.io is now resolved even if recovery alerts are off. It stayed open before, and the next outage could be added to it without paging anyone.
- **Repeated incident emails.** When one address of an email channel fails, the other people no longer get the same incident email again.
- **Deleted projects.** Incidents of a deleted project no longer send reminders or escalations.
- **Secrets in console output and reports.** The live and stored console output of a run now also hides a secret that a script prints URL-encoded, base64-encoded (also as part of a login header) or with colour codes inside it. The stored summary of a k6 run hides secrets too. Reports now also hide a secret in which Playwright highlights the characters that differ from the expected value.
- **Far-away targets.** Monitors and webhook alerts no longer fail when a server with both IPv4 and IPv6 addresses takes more than a quarter of a second to accept the connection.
- **Valid URLs shown as down.** HTTP and website monitors now check addresses that contain `..`, `@`, `data:` or similar in the path or query, or a host such as `localhost.example.com`, instead of always failing them.
- **False downtime.** A monitor no longer goes down when an older check finishes after a newer one. A late check also no longer changes how many failures or passes in a row are counted for alerts and incidents.
- **Runs during a short outage.** A run keeps its result and report when Supercheck has a short outage during the run, and a run you cancel at that moment still stops. A passed run is no longer reported as timed out when the connection failed just as it finished.
- **Unusual run output.** A test that prints a very long number or line, or writes a result file with millions of entries, no longer delays other runs or slows down the app. A result file with millions of entries is refused, and the run fails with a clear message. For k6 the limit is 10 MB or 250,000 entries.
- **Dashboard with large load tests.** The dashboard now loads in a project with a long k6 run with many virtual users, for example an hour with 600. It failed before.
- **Very large k6 numbers.** The result of a k6 run is now saved when a count or time in it is over 2 billion. The k6 analytics show such a number as 2,147,483,647, and the report keeps the exact one.
- **AI Fix.** AI Fix now works from the failures the run recorded and counts each one once. It no longer adds a second summary that could be wrong, and it skips result files over 5 MB. For k6, it now sees failed checks, and it no longer calls a passed threshold failed.
- **Monitor status during a Supercheck problem.** When Supercheck itself cannot start a check, the monitor now keeps its status and uptime. It was shown as down before, although your site had not been checked. With several locations, a check that Supercheck skips in one of them no longer causes a false Down or Recovered alert.
- **Job success alerts.** A job with a custom alert message no longer sends that failure text when it passes.
- **Prometheus and Tempo connection tests.** Testing a Prometheus connector now works with Grafana Mimir, Thanos and other Prometheus-compatible services. Testing a Tempo connector works behind a gateway that only allows queries.
- **Alerts for jobs that could not start.** A scheduled job that fails before it runs, for example because no location is available or its scripts cannot be prepared, now sends the job failure alert you set up.
- **Runs that lose their runner.** A run whose runner is removed before it finishes is now recorded as interrupted instead of cancelled by a user, and a synthetic monitor skips that check instead of counting it as downtime. If it happens three times in a row, the monitor reports an error.
- **Synthetic checks during runner problems.** When the test runner itself fails, a synthetic monitor now skips that check instead of reporting your site as down. If it happens three times in a row, the monitor reports an error.
- **Large test results.** A run that produces more than 100 MB of files now fails with that reason. Long performance tests no longer reach the limit because of raw data that was never shown.
- **After an interrupted run.** A job run that was cut off on our side no longer sends "Job failed" to your phone, turns a requirement to failing or keeps an incident open. A real failure right after it now reaches your phone.
- **Incidents of paused jobs.** When a job fails and its next runs are blocked for days, for example by a spending limit, its incident now ends once the job passes again.
- **File variables.** A script can now pass `getFile` or `readFile` on, as in `keys.map(getFile)`. The run used to say the file variable was not defined.
- **Cancelled runs.** Cancelling a run whose runner had stopped now ends the test itself, not only its record.
- **Scripts that start their own browser.** A Playwright script that calls `chromium.launch()` itself, or records its own trace, now runs exactly as you wrote it. Supercheck used to add code to it that could make it fail.
- **Results when a report cannot be saved.** A job or performance test keeps its real result when only its report could not be saved. It used to be marked as failed.
- **Very long live output.** The live console of a run now stops at 10 MB and says so. The run goes on, and the saved console is unchanged.
- **Status page and dashboard loading.** Public status pages and the dashboard load up to a second faster, and a status page stays responsive when many people open it at once.
- **Subscriber notifications.** Subscribers of a status page no longer wait for a larger page's notifications to finish sending. Incidents posted at the same time take turns.
- **Status page updates.** Components and automatic incidents follow your monitors sooner when many status pages are in use. Editing a component waits less for the background update.
- **"Down" after "Recovered".** A failure alert that could not be sent at first is no longer sent once the site is up again. A late "Recovered" is no longer sent while the site is down again, and one failed check during a recovery no longer cancels it.
- **Alerts after a resume.** A monitor that is still down after you resume it now alerts again. When the site came back while the monitor was paused, you now get the recovery alert. A check or heartbeat ping from before the pause no longer sets the status.
- **"Recovered" without "Down".** When only the first check of a new or resumed monitor fails, you no longer get a recovery alert for a failure you were never told about.
- **Checks that could not start.** A monitor now skips a check that Supercheck could not start because of a short problem on Supercheck's side. It was shown as down before.
- **Timeouts of requests with a secret.** An HTTP monitor whose login uses a variable now reports a slow site as a timeout, not as a system error.
- **Uptime.** A check that ended without a result no longer counts as downtime because some of its locations did not answer.
- **Location switched off.** When Supercheck turns off the location a monitor runs in, the checks that could not run no longer count as downtime. The message on the monitor now says what to do.
- **Stopped Copilot answers.** An answer you stop, or leave by reloading or closing the tab, stays marked as interrupted. It used to look complete after a reload, and Copilot treated it as complete.
- **Integrations in AI investigations.** AI now knows how to search GitHub, GitLab, Sentry, Tempo, CloudWatch and PagerDuty, and which repository belongs to the service when its **Repository URL** is set. A mistake in a search, such as a missing Kubernetes namespace or GitLab project, no longer stops the integration for the rest of the run. A GitHub search that names no repository is refused, because GitHub answered it with commits from unrelated public projects.
- **Copilot errors.** When the AI service does not answer, or the connection drops partway through an answer, Copilot now says so.
- **Changing a recurring maintenance window while it runs.** A new start that would be lost, or that falls before the running window ends, is now refused with a message to end it first. The window used to drop the new date or keep muting alerts after you ended it. Editing a recurring window after you end it no longer starts it again, unless you set its start to now.
- **Recurring maintenance on status pages.** An upcoming maintenance post that you delete, reschedule or change is no longer posted again, and subscribers are not notified a second time. The next occurrence is posted as usual.
- **Incident page tabs.** Saving feedback on an investigation no longer puts a tab you had left back in the page address, so a reload opens the tab you were on.
- **Unsaved changes in the Playground.** A new test you have not edited no longer asks to replace unsaved changes when a recording arrives, or warns when you leave the page.
- **Reopened incidents stay open.** An incident you reopen after it resolved by itself now stays open until you resolve it, or until its check fails and recovers again. It used to close again within a minute.
- **AI results after a reopen.** After an incident is reopened, an AI conclusion from before the reopen is marked as such, and a new evidence brief replaces it. The old conclusion used to look current, and the new brief was not shown.
- **Incidents of a check linked to several services.** The incident now opens on the service the check monitors, and is assigned to that service's owner. It could open on a service that only depends on it.
- **Datadog connector.** A search with several tags, or with `source:`, now finds the matching events. It used to return nothing. `OR` and `NOT`, which Datadog cannot use here, are now refused with a message. Update the Private Agent to get this fix.
- **Statistics from Loki, New Relic and Splunk.** AI SRE now sees the last, lowest, highest and average value of each series over the whole time window. Long results used to be cut, which could hide the latest values or whole series. Update the Private Agent to get this fix.
- **Newest logs from Elasticsearch.** A search with more matches than the row limit now returns the newest ones, not the oldest. Update the Private Agent to get this fix.
- **Incomplete answers from a data source.** When Elasticsearch, Prometheus, Loki or Azure Monitor can only answer in part, the result is marked as incomplete. AI SRE could take it as proof that nothing was wrong. Update the Private Agent to get this fix.
- **Private Agent restarts.** A search no longer hangs for up to 5 minutes when its Private Agent restarts or gets a new token, and an agent delivers a finished result again when Supercheck was restarting. An MCP tool call that may change something is never run a second time. One short connection problem no longer marks an agent as unhealthy, or keeps its connectors out of the rest of an investigation. Update the Private Agent to get this fix.
- **Private Agent on networks with IPv4 and IPv6.** The agent now tries a data source's other addresses when the first one does not answer. Update the Private Agent to get this fix.
- **Secrets in earlier evidence.** Evidence saved before Supercheck knew how to recognize a secret in it is now cleaned whenever it is shown or sent to the AI, including its saved query and link.
- **Secrets in Kubernetes evidence.** Pod annotations, which can hold a copy of the pod's configuration, are no longer stored as evidence. Values of variables with a secret-looking name are also hidden when a source lists them as name and value.
- **Connector credentials that cannot be read.** When a stored credential cannot be decrypted, for example after the encryption key changed, Supercheck now asks you to enter it again. A Private Agent also goes on with its other searches.
- **PagerDuty connector.** A search for two statuses now returns the incidents in either of them. It used to return nothing.
- **Schedules that never run.** The API, CLI and config-as-code now refuse a job schedule for a day that does not exist, such as 31 April. It used to be accepted, and the job never ran.
- **Outage duration in recovery alerts.** When a service recovers during a maintenance window, the alert sent after the window now gives the time until the recovery, not until the end of the window.
- **Queued runs after a restart.** A run that waits for free capacity now starts within seconds of an app restart. It could wait 5 more minutes for a slot that nobody used.
- **Failed actions say so.** Subscriber actions, notification deliveries, project locations, document details and MCP tools now show an error when the server cannot be reached. They used to do nothing or keep loading.
- **Heartbeat alerts while a channel is down.** When no channel accepts a heartbeat alert, it is now sent again every 3 minutes, up to 5 times. It used to wait for the next missed ping, which for a daily job came a day later. A reported failure that a successful ping follows at once is alerted too. A failure reported before you paused the monitor no longer alerts after you resume it.
- **Heartbeat settings in the wrong place.** The API now refuses `cron`, `timezone` and `graceMinutes` outside `config.heartbeat`. They were ignored, and the monitor expected pings at its default interval.
- **Unsubscribe link in mail apps.** Mail apps that open the unsubscribe link in a browser now show the unsubscribe page instead of an empty one.
- **Copilot actions someone else already did.** When you confirm a card for an incident that is already acknowledged or resolved, Copilot now says that nothing was changed, and that your resolution summary was not saved.
- **Reopened incidents.** Reopening an incident no longer shows **Resolve this incident too?** straight away because its status page post was resolved before the reopen.
- **Incidents that reopen by themselves.** When a monitor fails again and its incident reopens, the outage on your status page is linked to that incident again.
- **Resolving a reopened incident.** A **Resolve** form that was left open no longer closes an outage that began after you opened it. You are told that the incident opened again.
- **Reopening an automatic status page incident.** If the same component already has a newer automatic incident, you are now told to update that one. It used to fail with a general error.
- **Status page feeds and lists.** One hidden control character in an incident no longer breaks the RSS or calendar feed for every subscriber, and open incidents and planned maintenance are no longer pushed out of the list by many newer resolved ones.
- **Private Agent queries.** When a data source rejects a query sent through a Private Agent, AI SRE can correct it and try again, instead of skipping that connector for the rest of the investigation.
- **Elasticsearch connector.** Elasticsearch API keys now work as connector credentials, directly and through a Private Agent. Access tokens keep working; if one is rejected, add `Bearer ` before it. Update the Private Agent to get this fix.
- **Google Cloud connector.** AI SRE reads all metric points in the time window, up to a limit, so short spikes are no longer missed. A log search that Google Cloud returns in several parts is read to the end or marked as incomplete, instead of reporting no logs.
- **Authenticator codes.** A two-factor code from your authenticator app works only once. To sign in or change two-factor settings again right away, wait for the next code.
- **Incidents that group several checks.** An incident now stays open until every check grouped into it has recovered. It used to resolve when the first check recovered, although another was still down. **Activity** shows which check recovered and which one still fails.
- **Services after an SSL alert.** A service no longer stays **Degraded** after you resolve its SSL expiry incident.
- **Incident messages.** When a monitor or job has no channels of its own, or none of its alerts were delivered, the **Default policy** channels that were told an incident opened are now also told when it is assigned, acknowledged, resolved or reopened by someone, and when AI SRE has a finding.
- **Automatic investigations in large outages.** With **Investigate new incidents automatically** on, an incident that opens while your organization already has the maximum AI runs in progress is investigated once a run finishes. Supercheck tries for up to 30 minutes, then says so in the incident's Activity. It was skipped without a note.
- **Job alerts after a restart.** If a worker stops unexpectedly just after a job run finishes, the run's alert is now sent a few minutes later instead of being lost. In rare cases it can arrive twice.
- **CloudWatch connector.** AI SRE reads every datapoint in the time window and shows the minimum, maximum and average, with the time of the maximum, so an earlier spike is no longer missed. A result with missing datapoints is marked as incomplete. Update the Private Agent to get this fix there.
- **Status page maintenance.** A component without monitors no longer goes back to an outage that was resolved while maintenance ran, and no longer stays **Under Maintenance** after overlapping maintenances end or a running window is cancelled.
- **Synthetic monitors.** A synthetic monitor only runs a test from its own project. If its test is in another project, the check reports that the test was not found.
- **Monitor URLs in server logs.** Credentials in a monitor's URL are no longer written to the app and worker logs when a check is queued or an SSL check runs.
- **Copilot replies cut off by a provider error.** When the AI provider fails while Copilot regenerates a reply, the earlier reply stays. A reply that stops halfway is marked as interrupted after a reload, instead of looking finished.
- **Private Agent connectors.** A search that returns only part of the matching results is now marked as truncated. Update the Private Agent to get this fix.
- **Connector query errors.** When **Preview data** fails, it now says why, such as a query the source did not accept, refused credentials or an endpoint it could not reach. Searches through a Private Agent name the connection problem too, after you update the Private Agent.
- **Alerts for jobs that waited but never started.** A job with failure alerts now notifies you when its run is given up after waiting for free capacity, or because its runner could not be reached. It used to fail silently.
- **k6 reports on phones.** Comparing two k6 reports on a small screen now shows them one below the other.
- **Finishing project setup.** **Setup is finished** now appears once that is saved. Leaving the page right after the click could bring the setup guide back.
- **k6 scripts without semicolons.** A k6 script whose `import` lines have no semicolons runs as written. It could fail with "Process exited with code 107" although it saved without an error.
- **Connecting an app with a new account.** If you sign up while connecting ChatGPT, Claude or another app, the connection page now offers **Create my workspace** and then continues. It used to stop at "No project to connect".
- **GitHub through a Private Agent.** AI SRE no longer loses a GitHub search when a commit date has a timezone offset.
- **GitHub commit times.** A GitHub search through a Private Agent now covers only the time window under investigation, so older commits no longer appear as evidence. Update the Private Agent to get this fix.
- **Runs and dashboard speed.** The Runs list and the dashboard's response times stay fast in projects with a long history of runs and monitor checks.
- **API reference.** The reference now covers project variables and files, k6 and Playwright analytics, dashboard statistics, monitor history, report files, requirement tags and other endpoints that were missing from it.
- **Reason in down alerts.** Every down alert now says why the monitor is down, such as "Received status code: 500", instead of only "Monitor is down in 1 location". `{{errorMessage}}` in webhook templates is filled for monitors too.
- **Timeout reason.** A website or HTTP check that runs into its time limit now says "Request timed out after 30 seconds" instead of "canceled".
- **Failed runs say why.** A failed Playwright run now names the failing test and its error even when its console output could not be read in full. Secrets are hidden in that text, also when they have several lines or appear in escaped or encoded form. A run that crashes is no longer recorded as cancelled, without an alert, because its error text mentions a cancellation.
- **Incidents from multi-location monitors.** A short outage that ends within a minute now still opens an incident, an acknowledged incident notes when its monitor recovers, and reminders count towards the incident's alerts, also when the monitor only opens incidents.
- **Incident severity back to Auto.** Changing a monitor's or job's incident **Severity** from a fixed level back to **Auto** is now saved.
- **Telegram channels.** A Telegram channel whose bot token was pasted with a space now receives alerts, and a token that cannot work is refused when it is saved.
- **Incident alert count.** An incident no longer shows one alert more than were sent when Supercheck had to recover a missed alert.
- **Playwright job timeouts.** A Playwright job that reaches its 5 minute limit now sends the **Job timeouts** alert and opens an incident, instead of being reported as an ordinary failure or not at all.
- **Failure alerts say why.** A failed job's alert now names the first failed test or the crossed k6 thresholds, and counts passed and failed tests correctly.
- **Reports at the time limit.** A single Playwright test that reaches its 5 minute limit now keeps its report. The extra export time is not charged.
- **Job updates keep what you leave out.** `supercheck deploy` and `PUT /api/jobs/{id}` no longer turn off a job's alerts or clear its schedule and description when the request leaves them out. Send an empty schedule or description to clear it, and `enabled: false` in the alert settings to turn alerts off.
- **Test API.** Creating or updating a test through the API now returns the script as text, as reading it does.
- **Monitor time range.** The range picked on a monitor's page (24h, 7d or 30d) now stays in the address, so reloading, sharing the link or going back opens the same range.
- **Editing older monitors.** A monitor saved with an older location rule or a URL that contains credentials can be edited again.
- **Heartbeat status in the API.** The API and MCP tools show the new status of a heartbeat right after a ping, not a few seconds later.
- **Deleting a location.** A run that is queued at the moment its location is deleted is no longer lost with the location's queue.
- **Service health.** A service now shows Healthy, Degraded or Failing from its linked monitors when no incident or alert is open, instead of always Unknown. The API, CLI and MCP show the same.
- **Deprecated services.** Setting a service to **Deprecated** in Edit now retires its dependencies like Archive does, so its alerts are no longer grouped with neighbouring services.
- **Linked resource names.** A service keeps showing the name of a linked monitor, job, test, component or k6 run when many newer ones exist, instead of "Unavailable resource".
- **Incident commander.** Someone made commander of an incident now gets an email.
- **Incident wording.** Copilot now writes incident numbers as #12 like the rest of the app, the email for a started maintenance says **Under Maintenance** instead of Monitoring, maintenance emails no longer open with a line about an incident, and a note you also posted to a status page says so in **Activity**.
- **Copilot and resolved incidents.** Copilot no longer offers to acknowledge, assign or resolve an incident that is already resolved.
- **Cut-off connector results.** A Direct connector search that reaches its row limit is now marked truncated, so a partial result no longer looks complete.
- **Deleting a Private Agent.** The message for an agent that is still in use now says to delete its connectors, instead of moving them, which is not possible.
- **Private Agent connector addresses.** A connector with a localhost or cloud metadata address is now refused when you save it, instead of failing when it is used.
- **Saved query permissions.** Saved queries and alert links now say when your role does not allow a change, instead of showing a general error.
- **Subscriber messages.** Status page emails, Slack messages, feeds and incident page titles now show the page's public **Headline** instead of its internal **Title**.
- **Maintenance messages in the page language.** Maintenance reminders and cancellation updates on a status page are now written in the page's language instead of always in English.
- **Deleting a maintenance window.** Deleting an active window that is on a status page now says to end it first.
- **Released custom domains.** A custom domain that moved to another status page or was never verified is now cleaned up, and a domain verified during the cleanup is kept.
- **Subscriber export.** The subscriber CSV export keeps its columns when a webhook URL contains a comma, and spreadsheets no longer read an address as a formula.
- **Requirements from documents.** Dollar signs in an uploaded document no longer change the text the AI reads.
- **Tag colors.** Changing only a tag's color, in the API or with `supercheck tag update --color`, no longer undoes a rename made at the same time. The API now accepts a color without a name.
- **Runs and checks that print binary data.** A test, k6 run or monitor whose output contains a NUL character now gets its result. The run used to stay on Running, and the check was lost or its alert showed a database error. The API now answers a request with a NUL character with a clear message instead of a server error.
- **Recordings without a name.** Saving a recording under a name of only spaces is refused. It used to create a test without a title.
- **AI credits used up.** AI Create, AI Fix and the k6 comparison analysis now say that the AI credits are used up and what to do next, instead of only asking to wait.
- **Expired session on a run page.** An open run page now goes to sign in when the session has expired, instead of staying on Running.
- **Report attachments.** Text and HTML attachments stored in a Playwright report now open as plain text.
- **Role changes keep access to deleted projects.** Members assigned to a deleted project keep that assignment when their role changes, so they have access again once the project is restored.
- **Organization API.** `PUT /api/organizations/{id}` checks the slug, logo and metadata, and monitor and subscriber limit errors name the free trial as the current plan.
- **Members without a project.** A signed-in member who has no project they can use is now told they have no access, instead of that their session has ended.
- **Verification emails for teams.** Teammates who sign up from the same office now all get their verification email, and asking for too many says how long to wait.
- **Audit log.** The audit log now records trigger keys being changed or deleted, organization renames, members joining, recorder keys being created or revoked, tag changes, notification channels linked to or removed from a monitor, a project's allowed locations, and tests and jobs created or changed through the CLI or API.
- **Dashboard tab.** Picking **Runs** under **Needs attention** while the page is still loading no longer jumps to **Incidents** a moment later.
- **Organization page.** When the organization cannot be loaded, the page says why and offers a retry.
- **Super Admin users list.** Roles are shown in words, such as **Project Admin**, in the list and in the **Role** filter.
- **App on phones.** Dashboard and status page cards, the requirement form, the organization menu and wide dialogs such as Select Tests and Invite Member now fit a phone screen, and names are no longer cut to a letter or two.
- **Readable status text and named controls.** Status badges and notes have more contrast in light mode, and copy buttons, selects and checkboxes that had no name now have one for screen readers.
- **Keyboard focus.** Closing a confirmation, dialog or side panel now returns focus to the button that opened it.
- **Runs in AI tools.** The MCP `list_runs` tool returns the second and later pages. It answered with an internal error before.
- **Clearer error messages.** Variables, tokens, trigger keys, recordings, maintenance windows, status page updates, incident reminders and Copilot questions now name the field and the limit when a value is refused.
- **Service owners.** The Services list and a service's page now show the person set as **Owner**. The list used to say **Unassigned** when only a person, not an owner team, was set.
- **Invitations.** The invite dialog and the invitation email no longer say that project editors and project admins can view the organization's other projects. Those projects stay hidden from them, as before.
- **Delivery history.** Alerts sent to PagerDuty, Jira Service Management, Splunk On-Call, Better Stack and incident.io now show that name in the **Provider** column instead of **Webhook**.
- **Telegram test in project setup.** A test message no longer fails when the chat ID was pasted with a space around it.
- **Credentials in evidence briefs.** Passwords and tokens in alert messages and run errors are now hidden before an evidence brief is written, as in investigations.
- **Investigations with a lot of evidence.** An investigation or Copilot answer no longer fails when an incident has a long history and many connectors.
- **Investigations after a reopen.** A reopened incident is investigated at the time it was reopened. Changes made just before the first outage no longer appear as its likely cause.
- **Connector evidence in briefs.** An evidence brief always includes results from your connectors, and the count it shows matches what was used.
- **Cut-off AI answers.** An evidence brief or investigation that the AI could not finish is marked as failed and can be tried again. It used to be saved as if it were complete.
- **Regenerating a Copilot reply.** **Regenerate** is offered on the newest reply only. On an older reply it replaced the newest one.
- **Deleting a check during an incident.** Deleting one monitor or job no longer resolves an incident while other checks in it are still failing.
- **Incident screens.** Incident, Trends and service lists show changes sooner, and an open incident refreshes every minute. If your connection drops while you fill in a form, what you typed stays.
- **Sentry connector.** A search returns only issues seen in the time window under investigation.
- **Incomplete connector results.** Jira, Confluence and Notion searches, and MCP tool discovery, now say when there is more than was read. Update the Private Agent to get this fix there.
- **Expired connector credentials.** Testing or searching a connector whose credential has expired now says so.
- **Saved queries through a Private Agent.** Saved queries up to 5,000 characters and quoted CloudWatch values now work. Update the Private Agent to get this fix. Kubernetes connectors no longer offer saved queries, which could never run.
- **AI SRE over MCP and the API.** Errors now give the real reason, such as an expired token or a missing plan, and a brief is still written from the evidence when the daily AI limit is reached, as in the app.
- **Results during a short outage.** A test, job or monitor check that finished keeps its result when Supercheck cannot reach its own database for up to a minute. A synthetic check that passed is no longer shown as failed because of it. A k6 run whose report cannot be saved keeps its result and metrics, without the report links.
- **Emoji and special characters.** Text that is cut in the middle of an emoji no longer makes a request fail or loses a run's details.
- **Telegram chat IDs.** A Telegram channel whose chat ID was saved as a number, for example through the API, now sends messages.
- **Synthetic monitor targets.** Changing the test of a synthetic monitor through the API or CLI now also updates its target.
- **Test titles.** The API refuses a test title that contains only spaces, as the app does.
- **Evidence briefs without evidence.** A brief for an incident with no evidence no longer shows a confidence score.
- **Restoring a backup on another server.** `backup.sh --restore` now restores the files into the storage Supercheck uses when the backup had another project name. It keeps the server's own addresses and ports, so a backup from a multi-server setup no longer fails half-way. It also checks the settings before it changes anything.
- **Error messages in dark mode.** Form errors, error boxes, delete entries in menus and the red border of an invalid field are now easy to read in dark mode. In light mode the red is a little darker.
- **Empty lists on phones.** Messages such as "No results" now stay in view when a list is wider than the screen. They used to sit outside the visible part.
- **Lists that look empty.** When your project loads slowly or cannot be loaded, lists now show that they are loading, or an error with a retry. They used to say that you had no tests, monitors or status pages.
- **Organization members and projects.** When the member or project list cannot be loaded, the **Organization** page now says so and offers a retry. It used to show an empty list and treat an owner as a viewer.
- **Screen readers and keyboard.** Buttons that show only an icon, such as the page buttons in **Select Tests**, now have a name for screen readers. The search field in **Select Tests** no longer loses focus while you type, and an empty result says so.
- **Test page.** When a test cannot be loaded, the page now says so and offers a retry, instead of saying that the test does not exist.
- **Choosing requirements from a document.** A click on the checkbox of a found requirement now selects or clears it. Only a click beside the checkbox worked.
- **Long text in Copilot.** A long link or ID in a Copilot message now wraps instead of running out of the message. In dark mode, **Load earlier messages** is no longer see-through.
- **Edits by two people.** When someone else changed a monitor, a requirement or the same status page setting after you opened it, your save is now refused and your text stays. It used to undo their change without a word. `PUT /api/monitors/{id}` offers the same check with `expectedUpdatedAt`.
- **Invitations to several projects.** An invitation still works when one of its projects has been deleted.
- **Unsaved status page settings.** What you typed in **Settings** stays when you look at another tab of the status page.
- **Pages that could not be loaded.** During a short outage, a run or requirement was shown as not existing. The page now says that it could not be loaded. **Try Again** on the error page loads it again; before, it only showed the same error.
- **Jobs that stayed on Running.** A job whose run ended while the browser was offline or asleep kept showing **Running** until you reloaded the page. It now updates when the connection is back.
- **Queued runs in the header.** The number of waiting runs is right again when more than 20 wait.
- **Editing a status page component.** Saving a component changes only what you edited. It used to write every field back, so it could reset a status that a monitor had set, or undo a change by someone else, while the form was open. Changing a component's monitors also no longer shows it as **Operational** for a moment while an open incident affects it.
- **Subscribing twice to a status page.** Subscribing by email now gives the same answer for every address, and says how to change an existing subscription. It used to announce an email that never came.
- **Subscribe errors in the page's language.** When a subscription is refused, the status page says why in its own language. In Arabic, the **Subscribe** dialog runs from right to left.
- **Status pages on a phone.** Components, status updates and subscribers no longer make the page scroll sideways.
- **Sign-up after a lost connection.** The sign-up form shows an error and can be sent again. It used to hang.
- **Sign-up and sign-in buttons.** The first click on **Create account** or **Sign in** after correcting a field now works. It used to be ignored.
- **Removed members.** Someone who is removed from an organization while signed in is told that access is denied, instead of getting a server error.
- **Refused secret reveals.** When someone without permission tries to reveal a secret, the attempt now shows in the organization's audit log.
- **Secrets saved through the API.** A secret saved with the project ID in capital letters can now be used by runs.
- **Renamed notification channels.** A channel renamed through the API or CLI keeps its new name when you open or save it in the app.
- **App URL in project setup.** Setup no longer moves on with an address that is not valid.
- **Viewers and requirements.** The requirement form no longer lets viewers fill in a form they cannot save.
- **Forms and project switches.** When another tab switched the project while a form was open, saving an incident, integration, Private Agent, service, status page, tag or CLI token is now refused with a message. It used to go to the other project.
- **Who has an incident.** The Command Center names the person who acknowledged an incident, also when it is assigned to someone else, and the assignee is told when somebody else acknowledges it.
- **Monitor addresses and ports.** The monitor form refuses a host such as `300.1.1.1` and a port that is not a whole number, instead of saving something else.
- **Status page created twice.** A double click on the create button no longer makes two status pages.
- **Plain database errors.** When our database has a problem, the app shows a plain message. Some pages used to show the text of the failed query, without its values.
- **Secrets in integration errors.** An error from an integration no longer repeats your credential. A sign-in page returned instead of data now says that the address did not answer with JSON.
- **Changing an integration's credential.** Saving an empty credential is refused, so a working one is not replaced by nothing.
- **Failed load tests say why.** The page of a failed k6 test shows the reason at the top, instead of only saying that its logs are not available.
- **Logs of a crashed load test.** The console log of a k6 run that stopped before its summary, for example because of a syntax error, now opens from the run page, the API, the CLI and MCP.
- **Unsaved test details.** Leaving a saved test with a changed title, description, priority, type or tags now asks first.
- **Planned maintenance on status pages.** A maintenance post now starts with "Scheduled Maintenance", in the page's language, instead of "Incident created".
- **Mobile app and time zones.** A phone with a time zone name that Supercheck does not know now gets alerts. It used to stay at "This phone is not connected yet".
- **Removed from a project in the mobile app.** The app now leaves a project you were removed from. It used to stay on its old data until you opened the app again.
- **Alert settings in the mobile app.** Changing several settings quickly on a slow connection no longer loses one of them.
- **Member access and tags.** Editing a member, test or requirement no longer removes projects or tags that could not be loaded or that a teammate just added.
- **Status page during a short outage of ours.** Visitors and feed readers no longer hear that your status page or incident does not exist.
- **Failed loads say so.** Escalation policies, paging, status pages, linked tests and service pickers now show an error with **Retry** instead of looking empty.
- **Runs that stay "running".** The Playground and a run's page now show the result after a lost connection, or when the run ends while the page opens.
- **API keys and variables.** A key reads **Expired** as soon as it ends, a file variable's description can be cleared, and a secret that cannot be shown says so.
- **Deleting a super admin's account.** **Delete account** now also refuses a super admin who has not turned on two-factor authentication. The super admin role has to be removed first.

### Security

- **Ending sessions.** Suspending an account, resetting a password or second factor, and signing out everywhere now end every session of that person, including one an administrator is using to act as another user.

## [1.8.1] - 2026-12-19

This release adds a warning when a monitor location goes silent, and improves status pages, job navigation and project access, with many fixes.

### Added

- **Silent locations.** A monitor checked from several locations now shows a warning on its page when one location has returned no result for three check intervals while the others keep reporting. The new **Location silent** alert notifies you once, and again when the location reports back. Turn it on or off in the monitor's alert settings.

### Changed

- **Jobs.** Selecting a job in the list opens a side panel with its summary, an **Open job details** button and whether alerts are on. Closing the panel takes you back. The job page links to **View trends**, and the analytics job picker is kept in the page address, with an **Open job** link.
- **Back navigation on runs.** **Back**, the report's back link and the breadcrumb on a run page return you to the page where you opened the run, such as the job. After you delete a run you return there too.
- **Job and analytics numbers.** The job page and the Playwright and k6 analytics tabs use the same rule for pass rate and average duration, and cancelled runs are left out.
- **Status page subdomain check.** The public subdomain lookup returns only the page's status, no longer its ID, and asks an address that sends too many lookups to wait before trying again.
- **Status page subscriptions.** Visitors on a shared network can subscribe more often before the limit applies. A new subscriber and its component or incident choices are saved together, so a failed save no longer leaves a subscriber for every notification, and a component deleted while the dialog is open asks the visitor to reload.
- **Status page appearance.** Incident pages use the page's custom colours, the status badge text keeps readable contrast, feed labels follow the page language, and the unsubscribe and verify pages use the page language and text direction. The incident subscriptions switch is disabled with a hint while page subscriptions are off.
- **Status pages.** Public status and incident pages refresh every minute while the tab is visible, and at once when a visitor returns or reconnects. Maintenance windows show **Under Maintenance** instead of an impact level, incident severities have distinct colours and labels, and resolved incidents show how long they lasted. Runs of days without incidents in **Past incidents** collapse into one row, the subscribe dialog shows fewer choices, and new email subscribers get the page logo in their first verification email.
- **Custom domains.** An unverified claim on a custom domain expires 7 days after it was made. The owner of a domain can take it over from another status page by adding the ownership record shown in the status page settings. A verified domain whose ownership record has been missing for 7 days in a row is released, so its next owner can claim it.
- **Saved diagnostic queries.** AI SRE saved queries are checked when you save them against the limits agents apply: 10 rows, 256 KB and 15 seconds. Existing queries over the limits still run, cut to the limits.
- **Plan page.** The plan page shows your trial or subscription status as a coloured badge, and its buttons match the pricing page.
- **Longer names in the dashboard.** Dashboard forms accept the same lengths as the API and CLI, so anything created from the CLI can be edited in the dashboard.
- **MCP.** `get_monitor` and `list_monitors` return `silentLocations`, `list_deployments` accepts up to 200 results, and `update_incident` no longer offers `resolved` (use `resolve_incident`).
- **Sign-in.** Sign-in shows clearer messages for common provider errors and expired verification links.

### Fixed

- Two notification channels added to a monitor at the same moment can no longer go past the channel limit.
- **Heartbeat monitors.** After a missed heartbeat and a recovery, the next missed ping now alerts on time, including for cron schedules with uneven gaps.
- **Job alerts.** When an older run passes after a newer run has failed, the job's incident stays open and no success alert is sent.
- **AI endpoint monitors.** A timeout above 300 seconds saved by an older version is now capped, so slow checks no longer show up as missing results.
- Blocked runs now show when they were blocked.
- **Requirements.** Users who can't upload or delete requirement documents, or delete requirements, no longer see those buttons. If tags fail to save, the form now says so instead of reporting success. Opening a link to a requirement far down the list works, and deleting a requirement from its side panel asks for confirmation once.
- The header's running and queued counts no longer show an older result after a quick refresh.
- **Fewer false Down alerts.** HTTP, website and port monitors retry once after a DNS failure or an unreachable network before marking the target down.
- CLI tokens can upload status page logos, favicons and covers again.
- Resending the webhook verification challenge from **Subscribers** now carries the subscriber's stored signing secret to its endpoint and shows it once to the admin. A new secret is issued only when the stored one cannot be read.
- **AI Fix** only runs on reports from your active organization.
- Resending an invitation is limited to a few times in a row, even under load.
- Re-subscribing a quarantined or unsubscribed webhook endpoint no longer changes it until the endpoint passes the verification challenge.
- **Notification tests.** Testing a Slack, Telegram or Discord channel now stops after 10 seconds if the service does not answer.
- **Status page Slack alerts.** Incident text containing `<!channel>` or links is now shown as plain text instead of notifying the channel.
- **Subscriber verification emails.** Resending a verification email now reports a failure when the email cannot be sent, and the previous link keeps working. Addresses that cannot receive email are no longer left pending.
- **Status badge.** The badge shows maintenance as soon as a maintenance window starts, like the status page.
- **MCP connectors.** A tool discovery that no Private Agent picks up in time is cancelled instead of running later.
- **Maintenance windows.** Editing a window's title or description now updates its status page post.
- **Test tags.** Adding a tag with an invalid ID returns a clear error.
- **Status page uptime.** A day when a component's monitors were only in maintenance now shows as no data instead of 100% when the component uses the weighted average method. Monitor history also matches the monitor page and status pages for days when the uptime calculation fell behind.
- **Dashboard uptime.** The dashboard's uptime and 30-day trend now count one check per cycle, judged by the monitor's region rule, so they match the monitor page and status pages. A maintenance-only day shows no data instead of 100%.
- **Cancelled runs.** Runs you cancel no longer count as failures in the dashboard or the Playwright and k6 analytics, and they are left out of the pass rate. They still count in total runs.
- **Status page images.** Images are now removed when you replace them, reset a status page's branding, or delete the status page. Old logos are trimmed to the newest three.
- **Monitor alerts.** A late result from a region that missed the deadline no longer hides the failure alert of a single-location monitor, a missed check inside a maintenance window no longer sends a recovery alert, and pausing a monitor stops its pending alert.
- **Duplicate monitor results.** A check is recorded and alerted on once, even when it is delivered twice.
- **Incident resolution with recovery alerts off.** When a monitor or job has recovery alerts off and its incident resolves itself, the channels that got the failure alert are now told it resolved.
- **Reopening a public incident.** Posting an update that moves a resolved status page incident back to an open status now says it reopened the incident, in the dashboard, API, CLI and audit log.
- **Ping, port and SSL checks** now time out when a host name takes too long to resolve, instead of waiting without limit.
- **Deleting a monitor.** Deleting a monitor while a status page incident is posted for it no longer fails with "Could not delete. Please try again."
- **Notification channels.** **Last used** also counts incident reminder, escalation and fallback pages. An email channel whose addresses are all undeliverable is no longer reported as delivered.
- **Run test count.** **Tests Executed** shows the tests the run actually executed.
- **Playwright analytics.** The p95 duration is calculated over every run in the period, not only the runs listed.
- **Investigation feedback.** An unsaved verdict and note stay when the panel reloads.
- **Similar incidents.** The duplicate warning for an open incident matches whole words and needs two shared title words.
- **Live run updates.** A run page stops reconnecting after repeated failures and refreshes once.
- **Subscribers.** If **Subscribers** fails to load, it shows an error with **Retry** instead of empty stats. Quarantined subscribers also sort and export as quarantined.
- **Status page accessibility.** Screen readers read each day's date, uptime and incidents, and the tooltip shows on focus or tap. The playground on a small screen says it needs a wider screen.
- **Status page feeds.** An incident opened more than 90 days ago and resolved inside the window is listed on the day it was resolved.
- **Header bars.** The **Running** and **Queued** bars show empty when capacity is 0.

### Security

- **Webhook subscriber URLs.** Status page viewers now see only the beginning of a webhook subscriber URL (for example `https://example.com/…`), since the path or query may carry a token. Editors and admins still see the full URL.
- **Webhook URLs in logs.** Webhook test logs and audit entries no longer include the full webhook URL.
- **Secret rotation audit.** Rotating a subscriber's webhook signing secret is recorded in the audit log.
- **Webhook signing secret.** When a visitor subscribes a webhook, the signing secret is sent only to the subscriber's endpoint and is no longer returned to the browser.
- **Project access.** Project admins and project editors can no longer see or open projects they are not assigned to. Project viewers, organization admins and owners are unchanged.

## [1.8.0] - 2026-12-11

This release adds two-factor authentication, deploy tracking, status page incidents from CI and a setup guide, and makes runs, monitors and alerts more reliable.

### Added

- **Two-factor authentication.** Protect your account with an authenticator app and backup codes. Turn it on under **Account → Security**.
- **Deploy tracking.** Record deploys from CI, the API or `supercheck deployments` (CLI 0.8.0). Service pages list recent deploys, and AI SRE investigations take them into account.
- **Status page incidents from CI.** Post, update and resolve status page incidents from the API or `supercheck status-incident` (CLI 0.8.0), and record a past outage with its start and end times.
- **Automatic status page incidents.** Set an impact level and a subscriber-notification choice for each component.
- **HTTPS for custom status page domains.** Status pages on your own domain get a certificate automatically. Point the domain's CNAME at the address in the status page settings, then select **Verify DNS**.
- **Setup guide.** A **Setup guide** button in the top bar shows your setup progress and opens the checklist in a side panel, in place of the dashboard card.
- **Help menu.** The sidebar's Help menu links to the docs and the changelog and shows the app version.
- **Trial emails.** A new trial gets a welcome email, a tip on day 3 and a reminder 3 days before it ends, in place of the halfway email.
- **Sign-up question.** The welcome step asks how you heard about Supercheck. Answering is optional.

### Changed

- **Monitor response time.** For a monitor checked from several locations, **Current** shows the average of the latest check in each location, and a tooltip lists them.
- **CLI logout.** `supercheck logout` revokes only the token it signed in with. Job trigger keys and tokens created with it keep working, so CI pipelines are not broken.
- **API requests.** A request body must be a JSON object, an oversized body answers `413` with the limit, and a well-formed ID that does not exist answers `404`.
- **Check timeouts.** Monitor check timeouts are capped at 300 seconds.
- **MCP tools.** Every MCP tool describes the shape of its result.
- **Maintenance windows.** A maintenance window shows as one compact time range, with the date and time zone named once.

### Fixed

- **Run status.** Cancelled runs show as cancelled, and failed runs show a readable reason instead of a false report timeout.
- **k6 runs.** Very short k6 runs have a report and console log, and a k6 script that never ends is stopped at its planned duration.
- **Heartbeat state.** A heartbeat monitor shows up or down as soon as a ping arrives, including a `/fail` ping.
- **Monitor checks.** A check always uses the monitor's current target, and a slow AI endpoint or website check is no longer marked missing in a region.
- **Monitor input.** Names, request headers and URLs with embedded credentials are checked when you save the monitor.
- **Monitor page.** The monitor detail page loads without shifting.
- **Tables.** List tables size their columns to fit the page, so the title no longer takes most of the width and desktop tables do not scroll sideways.
- **Incidents and maintenance.** Incident numbers, maintenance targets and removed monitors are handled the same way in the app, API and MCP.
- **Status page notifications.** Subscriber notifications retry for about 30 minutes, so a short outage of the receiving endpoint no longer drops them.
- **Microsoft Teams.** A Teams channel whose webhook no longer exists fails **Test connection** and alert delivery with a clear message.
- **Alert history.** Alerts from a deleted monitor or job stay in the alert history.
- **Run details.** Run details link to the console log, and the failure reason names the first failing test.
- **Requirement coverage.** Coverage refreshes after a k6 job runs.
- **Connector errors.** A failed connector check shows a short TLS message instead of raw OpenSSL text.
- **Audit log.** Notification channel changes and test runs started from the API or CLI are recorded.
- **Limits and usage.** Draft status pages no longer count toward the status page limit, and usage no longer counts deleted projects.
- **Speed.** Pages that refresh often, such as an open monitor, respond faster.

### Security

- **Secrets in logs.** A script that prints its environment no longer writes encoded secrets to the run log.

## [1.7.0] - 2026-12-05

This release adds heartbeat, MCP and AI endpoint monitors, agent tests, maintenance windows and incident handling.

### Added

- **Heartbeat monitors.** Monitor cron jobs and backups with a ping URL; a missed or failed ping raises an alert.
- **MCP monitors.** Check a remote MCP server's sign-in and tools, and get warned when its tools change.
- **AI endpoint monitoring.** Check an OpenAI-compatible API, including key, credit, rate-limit and streaming failures.
- **Agent tests.** Run your AI agent through repeated prompts and assert on pass rate, tool use, latency and tokens.
- **Maintenance windows.** Schedule one-off or recurring maintenance that pauses alerts and keeps uptime accurate.
- **Incident handling.** Declare incidents, add notes, update status and write post-mortems from the app, API, CLI and MCP.
- **Reminders and escalation.** Get reminded about unacknowledged incidents and escalate to a channel or teammate.
- **Paging channels.** PagerDuty, Jira Service Management, Splunk On-Call, Better Stack and incident.io.
- **Service map and job pages.** See service dependencies, and each job's schedule, results and history on one page.
- **Guided project setup.** Add your first monitors, alert channels and status page from a getting-started checklist.
- **Restore deleted projects.** Deleted projects can be restored.
- **Flaky test rate.** See how often each test passed only after a retry.

### Changed

- **Navigation.** A simpler sidebar with one Create menu and live counts of monitors down, open incidents and running jobs.
- **Incident page.** Overview, Investigation and Post-mortem tabs, with a short AI summary.
- **MCP permissions.** New connections get only the permissions you choose.
- **Status page subscribers.** Subscriber notifications are opt-in.
- **Webhook retries.** Failed webhook deliveries are retried, so receivers should ignore duplicates.

### Removed

- **Opsgenie.** The Opsgenie channel and connector are removed.

### Security

- **Secret protection.** Secrets are redacted from AI agent results.

## [1.6.0] - 2026-11-05

This release adds incident watchers, incident Copilot and automatic investigations.

### Added

- **Incident watchers.** Follow an incident to get email updates.
- **Incident defaults.** Set default channels and reminders for each project.
- **Incident Copilot.** Draft customer-facing status updates and resolution notes.
- **Automatic investigations.** Optionally investigate severe incidents automatically.
- **MCP incident actions.** Acknowledge, assign, resolve and investigate incidents from AI tools.
- **Organization deletion.** Owners can delete their organization.

### Fixed

- **Alert delivery.** Monitor alerts are retried instead of being lost.

### Security

- **Status page subscribers.** Unsubscribe links are signed; links in emails sent before 1.6.0 no longer work.
- **Private monitor targets.** Monitors cannot target private network addresses.

## [1.5.0] - 2026-10-30

This release adds incident ownership, structured investigations and more AI SRE connectors.

### Added

- **Alerts open incidents.** A failing monitor or job opens one incident, and recovery resolves it.
- **Incident ownership.** Assign an owner and commander, and acknowledge incidents.
- **Structured investigations.** A conclusion, ranked hypotheses with evidence, and similar past incidents.
- **More AI SRE connectors.** Jaeger, New Relic, Splunk, Google Cloud and Azure Monitor.
- **Account settings.** Edit your name and photo, and see connected apps.
- **Delivery history.** See every notification that was sent.

### Changed

- **Notification formatting.** Emails share one layout, and Slack, Teams, Discord and Telegram messages use each platform's formatting.
- **Monitor frequency.** Synthetic monitors run at most every five minutes.

### Fixed

- **Monitor accuracy.** Skipped checks are no longer recorded as down.

### Removed

- **Investigation Map and Signals.** Both views are removed.

## [1.4.0] - 2026-10-26

This release adds an MCP server and brings requirements and status pages to the API and CLI.

### Added

- **MCP server.** Let AI tools read your project with OAuth sign-in and role checks.
- **More of Supercheck over the API.** Manage requirements, status pages and monitor tags from scripts and the CLI.
- **Browser sign-in for the CLI.** Approve a short code in the browser instead of copying a token.
- **Status page maintenance.** Scheduled maintenance, and automatic outage and recovery incidents.
- **Cloud trial.** New Cloud organizations start with a free trial.

### Changed

- **Playwright 1.64.** Elements in hidden iframes count as hidden, `ariaRef()` is replaced by `ariaSnapshot()`, and video options move to `recordVideo`.
- **Automatic triage.** Automatic AI SRE triage is opt-in.
- **Status page health.** Component health follows linked monitors.

### Removed

- **Slack and Teams commands.** Inbound incident commands from Slack and Teams are removed.

## [1.3.6] - 2026-09-15

### Added

- **AI SRE.** Incident management, service topology, investigations, Copilot and Private Agents.
- **Integrations.** Datadog, Elasticsearch, OpenSearch, GitLab and PagerDuty.

## [1.3.5] - 2026-06-17

### Added

- **Alert integrations.** Custom JSON payloads for webhooks, and PagerDuty deduplication and automatic resolution.
- **Spending limits.** Set spending limits and get notified before you reach them.

## [1.3.4] - 2026-04-13

### Added

- **File variables.** Use CSV, JSON, YAML, XML and text fixtures in Playwright and k6 tests.

### Fixed

- **Status page domains.** Custom domains route reliably, and setup is clearer.

## [1.3.3] - 2026-03-22

### Added

- **Sandboxed execution.** Tests run in isolated sandboxes with restricted network access.
- **Execution locations.** Choose which locations run each project's checks.

## [1.3.2] - 2026-03-12

### Added

- **Organization settings.** Rename organizations and manage invitations.
- **Status page contacts.** Add an email or URL contact, and see failed linked monitors at a glance.

## [1.3.1] - 2026-02-25

### Added

- **Status pages.** More than 20 languages, embeddable badges and calendar feeds.

## [1.3.0] - 2026-02-16

### Added

- **Supercheck CLI.** Testing, monitoring and reliability as code with `@supercheck/cli`.
- **AI analysis.** Health assessments for monitors and diagnosis for Playwright and k6 runs.
- **TypeScript.** TypeScript support for Playwright and k6 scripts.

## [1.2.3] - 2026-01-22

### Added

- **Supercheck Recorder for Edge.** The recorder extension is available for Microsoft Edge.
- **Monitoring.** Custom headers for HTTP monitors, and checks for services that should be down.
- **Variables in monitors.** Use variables and secrets in synthetic monitor scripts.

## [1.2.2] - 2026-01-17

### Added

- **Supercheck Recorder.** Record browser interactions as Playwright tests.
- **Requirements from documents.** Extract requirements from uploaded documents with AI.
- **Microsoft Teams.** Send notifications to Teams.

## [1.2.1] - 2025-12-17

### Added

- **Regional execution.** Run checks from multiple regions.
- **Faster navigation.** Dashboards, editors and status pages load faster.

## [1.2.0] - 2025-11-16

### Added

- **AI test generation.** Generate browser, API and performance tests.
- **Performance testing.** k6 load tests with dashboards and run comparisons.
- **Public status pages.** Custom domains, and RSS and Slack subscriptions.
- **Roles.** Organization roles and permissions.
- **Account security.** Email verification, login lockouts and hashed API keys.

## [1.1.0] - 2025-09-22

### Added

- **Monitoring.** HTTP, ping and port monitors with notifications.
- **Jobs and variables.** Scheduled jobs and test variables.

## [1.0.0] - 2025-08-29

### Added

- **Browser and API testing.** Playwright browser tests and API tests.
- **Runs and reports.** Test runs with reports and results.
- **Teams.** Projects, members and sign-in.

[Unreleased]: https://github.com/supercheck-io/supercheck/compare/v1.8.1...HEAD
[1.8.1]: https://github.com/supercheck-io/supercheck/compare/v1.8.0...v1.8.1
[1.8.0]: https://github.com/supercheck-io/supercheck/compare/v1.7.0...v1.8.0
[1.7.0]: https://github.com/supercheck-io/supercheck/compare/v1.6.0...v1.7.0
[1.6.0]: https://github.com/supercheck-io/supercheck/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/supercheck-io/supercheck/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/supercheck-io/supercheck/compare/v1.3.6...v1.4.0
[1.3.6]: https://github.com/supercheck-io/supercheck/compare/v1.3.5...v1.3.6
[1.3.5]: https://github.com/supercheck-io/supercheck/compare/v1.3.4...v1.3.5
[1.3.4]: https://github.com/supercheck-io/supercheck/compare/v1.3.3...v1.3.4
[1.3.3]: https://github.com/supercheck-io/supercheck/compare/v1.3.2...v1.3.3
[1.3.2]: https://github.com/supercheck-io/supercheck/compare/v1.3.1...v1.3.2
[1.3.1]: https://github.com/supercheck-io/supercheck/compare/v1.3.0...v1.3.1
[1.3.0]: https://github.com/supercheck-io/supercheck/compare/v1.2.3...v1.3.0
[1.2.3]: https://github.com/supercheck-io/supercheck/compare/v1.2.2...v1.2.3
[1.2.2]: https://github.com/supercheck-io/supercheck/compare/v1.2.1...v1.2.2
[1.2.1]: https://github.com/supercheck-io/supercheck/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/supercheck-io/supercheck/releases/tag/v1.2.0
