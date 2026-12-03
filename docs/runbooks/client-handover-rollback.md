# Rolling back from the client hand-over build

What to check before switching the backend and workers back to the previous build
(d43b921, or anything older), and what to do afterwards. Every SQL below is read-only.

This build hands a recycled pool (one with a permanent system sub-domain,
`placeholder_domain`) to the client's admin during placement and brings our admin back
when the client is cancelled. Its state lives in four places the previous build does not
read:

- two columns on `admin_accounts`: `operator_google_id` (the Google id of our admin) and
  `operator_removal_pending` (a hand-over still has to delete our admin from the client's
  workspace);
- the pool journal (`admin_pool_events`): a hand-back journals `operator_creating`,
  `seat_freeing` and `seat_freed` before and after its Google changes, so a resumed
  hand-back recognises the admin it created and never deletes a second user to free a
  seat;
- the steps of hand-back tasks (`migration_tasks.steps`), which end with four done
  "guard" entries;
- the order status `pending_delete` with no timers, for an order whose automatic billing
  delete failed.

## What the previous build does with recycled pools

- It knows nothing about hand-overs. It runs every pool through `impersonation_email`,
  and on a pool a client holds that is the **client's own admin**.
- **Hand-back tasks are safe.** A hand-back made by this build carries done "guard"
  entries for the four primary-swap step keys (`prepare`, `verify_swap`, `migrate_admin`,
  `remove_domain`; this build's own last step is `remove_client_domain`). The previous
  build's runner finds nothing to run and marks the task *succeeded* without a single
  Google call. This was tested with the real d43b921 runner for pending, waiting,
  stale-running and Retry-after-failed tasks. Their domains stay `cancelling`.
- **Everything else on a client-held pool is NOT safe under the previous build.** A
  domain, order, project or user cancel deletes the client's other users acting as the
  client's admin, then fails on the domain and leaves no admin of ours. "Reset to
  available" marks the pool available while the client still holds it.
- **The previous build's billing worker cancels orders on its own** when the server has
  `STRIPE_SECRET_KEY` set: every 5 minutes it suspends unpaid Stripe orders whose
  `scheduled_suspend_at` has passed and deletes those whose `scheduled_delete_at` has
  passed, through the same order cancel. On a client-held pool that is the unsafe cancel
  above, started by nobody (see Q6).
- It never removes our admin from a client's workspace after a hand-over whose removal
  is still pending (`operator_removal_pending`): that account stays there, holding one of
  the client's seats, until this build runs again (see Q4).
- It never retries securing our admin on a pool that emptied out (see Q5), and its pool
  picker does not know such a pool is not secured yet: it offers it to a new client.
- Primary-swap tasks run under the previous build as they always did.
- An order whose automatic billing delete failed is `pending_delete` with no timers. The
  previous build does not delete it on its own either (it deletes only orders whose
  `scheduled_delete_at` has passed). Staff use Delete now or Reactivate, as with this build.
- The schema change (migration `20261203030000_add_operator_handover_state`) only adds the
  two columns. The previous build ignores them. **Do not roll the migration back.**

## Before switching

1. Stop the new API and the worker first, so nothing changes between these checks and
   the switch.
2. Run these six checks.

**Q1. Recycled pools a client holds.** Under the previous build, never cancel anything
on these pools and never press "Reset to available" on them. Adding users is fine; it
goes through the client's admin just as it does now.

```sql
SELECT id, display_name, impersonation_email, placeholder_email
FROM admin_accounts
WHERE placeholder_domain IS NOT NULL
  AND NOT is_placeholder
  AND lower(placeholder_email) LIKE '%@' || lower(placeholder_domain)
  AND lower(impersonation_email) NOT LIKE '%@' || lower(placeholder_domain);
```

**Q2. Hand-back tasks without the guard. This must return no rows.** Such a task was
made by a build from before this one, and the previous build would run it as a primary
swap and give the pool to the client's admin. If any row appears, finish those tasks on
this build first, or do not roll back.

```sql
SELECT id, status, client_domain
FROM migration_tasks
WHERE steps @> '[{"key":"restore_operator"}]'::jsonb
  AND NOT steps @> '[{"guard":true}]'::jsonb
  AND status::text IN ('pending', 'running', 'waiting', 'failed');
```

**Q3. Unfinished hand-backs (for information).** The previous build will show these as
succeeded without doing anything. Note them: you press Retry on them after rolling
forward.

```sql
SELECT t.id, t.status, t.client_domain, a.display_name
FROM migration_tasks t
JOIN admin_accounts a ON a.id = t.admin_account_id
WHERE t.steps @> '[{"key":"restore_operator"}]'::jsonb
  AND t.status::text IN ('pending', 'running', 'waiting', 'failed');
```

**Q4. Recycled pools where our admin is still being removed after a hand-over, or still
runs a pool that a client is being placed on (for information).** The previous build
does neither of these steps. A pool with `operator_removal_pending` true keeps our admin
(the account with Google id `operator_google_id`, at `placeholder_email`) in the client's
workspace, holding a seat, for as long as the previous build runs. After rolling forward
the sweep deletes it within a few minutes; if you stay on the previous build for long,
ask the client to delete that account, or roll forward. For a pool our admin still runs,
press Retry on its order after rolling forward.

```sql
SELECT id, display_name, impersonation_email, placeholder_email, operator_google_id, operator_removal_pending
FROM admin_accounts
WHERE placeholder_domain IS NOT NULL
  AND NOT is_placeholder
  AND (operator_removal_pending
       OR lower(impersonation_email) LIKE '%@' || lower(placeholder_domain));
```

**Q5. Recycled pools kept off the market because their last cancel did not finish (for
information).** When a pool empties out, this build makes our admin the only super admin
and gives it a new password before it offers the pool again. If that failed (its journal
says why: `operator_secure_failed`), or the cancel stopped right after Google removed the
domain, the pool is not available. The previous build never finishes it, and its pool
picker would offer it to a new client anyway. After rolling forward the domain-verify
sweep finishes it within a few minutes; to finish it at once, press Finish cancel on the
cancelled domain (shown in `cancelled_domain`) on its order's page, or Retry on the pool's
hand-back task.

```sql
SELECT a.id, a.display_name, d.domain AS cancelled_domain, d.removed_at
FROM admin_accounts a
JOIN LATERAL (
  SELECT domain, removed_at
  FROM order_domains
  WHERE admin_account_id = a.id AND status::text = 'cancelled' AND removed_at IS NOT NULL
  ORDER BY removed_at DESC
  LIMIT 1
) d ON true
WHERE a.status::text = 'active'
  AND a.placeholder_domain IS NOT NULL
  AND NOT (a.is_placeholder AND a.idle_since IS NOT NULL)
  AND lower(a.impersonation_email) LIKE '%@' || lower(a.placeholder_domain)
  AND NOT EXISTS (SELECT 1 FROM order_domains x
                  WHERE x.admin_account_id = a.id AND x.status::text <> 'cancelled' AND x.removed_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM client_domains c
                  WHERE c.admin_account_id = a.id AND c.removed_at IS NULL);
```

**Q6. Orders the previous build's billing worker would cancel on its own on Q1 pools.
Deal with every row before switching.** Either clear these orders' timers (they are
re-armed by billing as usual after rolling forward), or keep the billing worker from
running while the previous build runs: stop its process, or unset `STRIPE_SECRET_KEY` on
the server for that time (it deletes nothing without it).

```sql
SELECT DISTINCT o.id, o.order_number, o.status, o.scheduled_suspend_at, o.scheduled_delete_at, a.display_name
FROM orders o
JOIN order_domains d ON d.order_id = o.id
JOIN admin_accounts a ON a.id = d.admin_account_id
WHERE o.payment_method::text = 'stripe'
  AND NOT o.manually_paid
  AND (o.scheduled_delete_at IS NOT NULL OR o.scheduled_suspend_at IS NOT NULL)
  AND o.status::text NOT IN ('cancelled', 'deleted')
  AND d.status::text <> 'cancelled' AND d.removed_at IS NULL
  AND a.placeholder_domain IS NOT NULL
  AND NOT a.is_placeholder
  AND lower(a.placeholder_email) LIKE '%@' || lower(a.placeholder_domain)
  AND lower(a.impersonation_email) NOT LIKE '%@' || lower(a.placeholder_domain);
```

To clear the timers of the rows found (this one writes; run it only after the switch is
decided, with the new API and worker stopped):

```sql
UPDATE orders SET scheduled_suspend_at = NULL, scheduled_delete_at = NULL
WHERE id IN (/* the ids Q6 returned */);
```

## While the previous build runs

- On Q1 pools, do not cancel anything (domain, order, project or user) and do not press
  "Reset to available".
- The billing worker must not reach a Q1 pool's order (Q6): the timers stay cleared, or
  the worker stays stopped (or `STRIPE_SECRET_KEY` unset) until you roll forward.
- Do not place a new client on a Q5 pool: the previous build offers it, although our
  admin there is not secured yet.
- Hand-back tasks show as succeeded and their domains stay `cancelling`. This is
  expected. Do not cancel those domains again.
- Do not deploy from an older checkout by accident: `deploy.sh` syncs whatever tree it
  runs from.

## After rolling forward

- When the migration worker starts, it shows every hand-back the previous build marked
  succeeded without running it as failed, with the message "An older version of the
  system was running and stopped this cancel before it finished (it changed nothing in
  Google). Press Retry to finish the cancel." Press Retry on each one. It resumes where
  it stopped: it keeps the admin of ours it had already created (recognised by its
  Google id and by the mark the hand-back stamped on it), and a hand-back that had
  already deleted one user to free a seat deletes no other.
- Check that none is left (read-only):

```sql
SELECT id, client_domain, error_message
FROM migration_tasks
WHERE status::text = 'failed'
  AND error_message LIKE 'An older version of the system%';
```

- Q4 pools with a pending removal need nothing: the sweep finishes them. Press Retry on
  the orders of the Q4 pools that our admin still runs, finish the Q5 pools as described
  there, start the billing worker again (or set `STRIPE_SECRET_KEY` back) if Q6 made you
  stop it, then run "Audit all".

## Related read-only checks before deploying this build

- Recycled pools with fewer than 2 seats. This build no longer offers them to new
  clients (the client's admin needs a seat of its own before our admin is removed):

```sql
SELECT display_name, total_licenses, is_placeholder, impersonation_email
FROM admin_accounts
WHERE placeholder_domain IS NOT NULL AND status::text = 'active' AND total_licenses < 2;
```

- Recycled pools flagged idle whose used-seat count rises by our admin's seat under this
  build (a client domain is still live on them, or Google holds other accounts):

```sql
SELECT a.display_name, a.idle_since IS NOT NULL AS idle_since_set, a.workspace_user_count,
       (SELECT count(*) FROM order_domains d
        WHERE d.admin_account_id = a.id AND d.status::text <> 'cancelled' AND d.removed_at IS NULL) AS live_domains
FROM admin_accounts a
WHERE a.is_placeholder AND a.placeholder_domain IS NOT NULL
  AND (coalesce(a.workspace_user_count, 0) > 0
       OR EXISTS (SELECT 1 FROM order_domains d
                  WHERE d.admin_account_id = a.id AND d.status::text <> 'cancelled' AND d.removed_at IS NULL));
```

- The automatic billing delete runs only when `STRIPE_SECRET_KEY` is set on the server;
  check whether it is before relying on it.
- Right after deploying, a placement the previous build left half done (no
  `operator_google_id` recorded yet, such as quartzlark) is not finished by the sweep on
  its own: press Retry on its order when you want it finished.

## Rolling back from the pool recycle build (to 701e310)

The build after 701e310 recycles a client's own workspace when its client cancels (a
`pool_recycle` migration task: our sub-domain made primary, our admin created on it, then
every user and domain of the client removed) and records whose workspace each new pool
is. What 701e310 does with that, as tested with its real migration runner:

- **Two new columns**, `admin_accounts.added_as` (migration
  `20261203160000_add_pool_added_as`): `ours` or `client` for every pool added from then
  on, NULL for every older pool; and `migration_tasks.order_domain_ids` (migration
  `20261203180000_add_migration_task_order_domain_ids`): the order domains a pool recycle
  removes, and nothing else (empty for every other task). 701e310 ignores both. **Do not
  roll the migrations back.**
- **Pool recycle tasks are safe.** Their steps start with the same four done guard
  entries as a hand-back, then `prepare`, `make_primary`, `bring_operator`,
  `clear_client` and `remove_client_domains`. 701e310 runs only `prepare` (it adds our
  sub-domain and its DNS TXT, nothing else) and then fails the task at `make_primary`, a
  step it does not know. Nothing is renamed, demoted or deleted: a task that had already
  created our admin keeps it, and one that had already switched to our admin deletes
  nothing. d43b921 and older builds mark the task succeeded without a single Google call.
- **After rolling forward**, press Retry on each pool recycle task the previous build
  failed (the migration worker also shows the ones an older build marked succeeded as
  failed). It resumes where it stopped. A Retry is refused, saying so, for a recycle
  that has nothing left to do: every domain it set out to remove is gone and its pool
  went on without it (made available, or a new client on it).

While 701e310 runs:

- Do not cancel any domain, order or project on a pool added as a client's workspace
  (`added_as = 'client'`), nor the primary domain of an old-style pool (added before pool
  types existed, its client's domain still the primary): 701e310 deletes the client's
  users and queues its own primary swap, which renames the client's admin onto our
  sub-domain. This build recycles the first and refuses the second. Cancel after rolling
  forward.
- Do not add pools: 701e310 leaves `added_as` empty, so such a pool stays an old-style
  pool for good (never recycled, never offered to a new client). Add them after rolling
  forward, or set `added_as` by hand afterwards.
- On New Order, pick each domain's pool by hand: 701e310's auto-pick may use old-style
  pools and may put two domains of one order into one pool.
