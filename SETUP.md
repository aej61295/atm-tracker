# ATM & Rent Tracker: turning on sync

Everything here is free. If any screen asks for a payment card, stop and skip it.

## 1. Supabase (keeps both phones in step), about 5 minutes

1. Go to **supabase.com**, sign in with GitHub, and click **New project**.
   Pick the **Free** plan, name it `family-tracker`, choose the **East US** region, and save the database password somewhere safe.
   (The free plan allows 2 projects, so this one and the station command center both fit.)
2. Open **SQL Editor → New query**, paste in all of `supabase/schema.sql`, and click **Run**. You should see "Success."
3. Go to **Authentication → Sign In / Providers → Email**, turn **Confirm email** OFF, and save.
4. Go to **Project Settings → API** and copy the **Project URL** and the **anon / publishable key**. Send both to Claude (they are safe to share).
   **Never** share the `service_role` or secret key.

## 2. On the phones

1. On Mom's phone, open the app, go to **Backup**, and tap **First time? Create the family account**. Use one family email and a password.
2. On Dad's phone, open the app, go to **Backup**, and **Sign in** with the same email and password.
3. That's it. Each phone stays signed in. Changes made with no signal are saved on the phone and sync when signal comes back.

Optional: once both phones are signed in, go to **Authentication → Sign In / Providers** and turn off **Allow new users to sign up**.

Note: Supabase pauses free projects after about a week with no use at all. If that ever happens, the app keeps working on each phone, and you can press **Restore** on the project in Supabase to turn syncing back on.
