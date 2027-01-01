# ATM & Rent Tracker

A simple phone app with two separate sections:

- **ATMs**: for each of 21 locations, the balance on the 1st of each month, and cash added, with per-location and all-location totals. Cash in the bank and cash on hand on the 1st can be typed in and are added to the ATM balances. Bank withdrawals are one list for all the stores, separate from every store's numbers. Cash check: count a machine and see if any cash is missing. TransAct's readings fill in the balance on the 1st, and a load missing from TransAct's list is pointed out. Other phones can get an alert when money is added.
- **Rent**: for each property, the monthly rent and the payments received, with paid / owes / not paid status and totals. Set a due day and a lease end date to get reminders on the Rent page.

- Every entry is saved on the phone first, so it works with no signal. With sync turned on (free Supabase, see SETUP.md), both phones sign in once to one family account and share the same numbers. This public code holds none of the data.
- Works offline once opened. Add it to the home screen (iPhone: Share → Add to Home Screen; Android: menu → Add to Home screen / Install app).
- Backup tab: save a backup file (restore it on a new phone) or download ATM or rent spreadsheets (CSV) for Excel / Google Sheets.

Static files only; hosted free on GitHub Pages (Settings → Pages → Deploy from branch `main`, folder `/ (root)`).
