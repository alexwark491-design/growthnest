import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { loadDB, saveDB, INVESTMENT_PLANS, calculateAccruedProfit, syncFirebaseToLocal } from './src/db-store.ts';
import { Transaction, ActiveInvestment, UserProfile, UserReview } from './src/types';

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ limit: '10mb', extended: true }));

  // Synchronize remote persistent state from Firestore prior to serving any routes
  try {
    console.log('[Startup] Synchronizing backend cache with remote Firestore...');
    await syncFirebaseToLocal();
  } catch (err) {
    console.error('[Startup] Failed to perform initial startup sync from Firebase. Continuing with local cached state...', err);
  }

  // Helper to log actions
  function log(msg: string) {
    console.log(`[Server] ${msg}`);
  }

  // --- API ROUTES ---

  // Get general trust stats & transaction timeline
  app.get('/api/trust-stats', (req, res) => {
    const db = loadDB();
    
    // Sort transactions so latest completed deposits/withdrawals are displayed
    const completedTransactions = db.transactions
      .filter(t => t.status === 'completed')
      .slice(-15)
      .reverse();

    const pendingTransactions = db.transactions
      .filter(t => t.status === 'pending')
      .slice(-10)
      .reverse();

    res.json({
      stats: db.stats,
      reviews: db.reviews.slice(-10).reverse(),
      completedTransactions,
      pendingTransactions,
      plans: INVESTMENT_PLANS
    });
  });

  // User Authentication - Register
  app.post('/api/auth/register', (req, res) => {
    const { username, email, password, referralCode } = req.body;
    let db = loadDB();

    if (!username || !email || !password) {
      res.status(400).json({ error: 'Please fill in all fields.' });
      return;
    }

    const cleanUsername = username.trim().toLowerCase();
    if (db.users[cleanUsername]) {
      res.status(400).json({ error: 'Username already taken.' });
      return;
    }

    // Check if referral exists
    let referredBy: string | undefined = undefined;
    if (referralCode && referralCode.trim()) {
      const cleanRef = referralCode.trim().toLowerCase();
      if (db.users[cleanRef]) {
        referredBy = cleanRef;
        db.users[cleanRef].referralCount += 1;
        log(`User ${cleanUsername} registered via referral code from: ${cleanRef}`);
      }
    }

    db.users[cleanUsername] = {
      username: cleanUsername,
      email: email.trim(),
      passwordHash: password, // Store password simply for our dev project
      balance: 0.00,
      withdrawn: 0.00,
      referredBy,
      referralEarnings: 0.00,
      referralCount: 0,
      createdAt: new Date().toISOString()
    };

    db.stats.totalInvestors += 1;
    saveDB(db);

    res.json({ status: 'ok', username: cleanUsername });
  });

  // User Authentication - Login
  app.post('/api/auth/login', (req, res) => {
    const { username, password } = req.body;
    const db = loadDB();

    if (!username || !password) {
      res.status(400).json({ error: 'Please enter username and password.' });
      return;
    }

    const cleanUsername = username.trim().toLowerCase();

    // Check for the custom requested administrator credentials
    if ((cleanUsername === 'rankinglord2@gmail.com' || cleanUsername === 'rankinglord2' || cleanUsername === 'admin') && 
        (password === '@Darko492' || password === 'admin123')) {
      const adminUsername = 'admin';
      res.json({ status: 'ok', username: adminUsername, role: 'admin' });
      return;
    }

    const user = db.users[cleanUsername];

    if (!user || user.passwordHash !== password) {
      res.status(401).json({ error: 'Invalid credentials.' });
      return;
    }

    res.json({ status: 'ok', username: cleanUsername, role: cleanUsername === 'admin' ? 'admin' : 'user' });
  });

  // Get User Profile & Calculate Accrued Dividends
  app.get('/api/user/profile/:username', (req, res) => {
    const username = req.params.username.trim().toLowerCase();
    const db = loadDB();

    const user = db.users[username];
    if (!user) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }

    const investments = db.investments[username] || [];
    const transactions = db.transactions.filter(t => t.username === username).slice(-50).reverse();

    // Calculate dynamic accrued profit right now
    const nowISO = new Date().toISOString();
    let accruedLiveTotal = 0;
    const investmentsWithAccrued = investments.map(inv => {
      const accrued = calculateAccruedProfit(inv, nowISO);
      accruedLiveTotal += accrued;
      return {
        ...inv,
        accrued
      };
    });

    res.json({
      username: user.username,
      email: user.email,
      balance: Number(user.balance.toFixed(4)),
      withdrawn: Number(user.withdrawn.toFixed(4)),
      referredBy: user.referredBy,
      referralEarnings: Number(user.referralEarnings.toFixed(4)),
      referralCount: user.referralCount,
      createdAt: user.createdAt,
      investments: investmentsWithAccrued,
      accruedLiveTotal: Number(accruedLiveTotal.toFixed(6)),
      transactions
    });
  });

  // Claim Live Profits
  app.post('/api/user/claim/:username', (req, res) => {
    const username = req.params.username.trim().toLowerCase();
    let db = loadDB();

    const user = db.users[username];
    if (!user) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }

    const investments = db.investments[username] || [];
    if (investments.length === 0) {
      res.status(400).json({ error: 'No active investments to claim profit from.' });
      return;
    }

    const nowISO = new Date().toISOString();
    let totalClaimed = 0;

    const updatedInvestments = investments.map(inv => {
      const accrued = calculateAccruedProfit(inv, nowISO);
      totalClaimed += accrued;
      return {
        ...inv,
        lastClaimedAt: nowISO,
        totalEarned: Number((inv.totalEarned + accrued).toFixed(4))
      };
    });

    if (totalClaimed <= 0.000001) {
      res.status(400).json({ error: 'Accumulating profit is too small to claim yet.' });
      return;
    }

    db.investments[username] = updatedInvestments;
    user.balance += totalClaimed;

    // Log a completed system profit transaction
    const dateStr = nowISO.replace('T', ' ').substring(0, 16);
    db.transactions.push({
      id: `claim_${Math.random().toString(36).substring(2, 9)}`,
      username,
      type: 'profit',
      amount: Number(totalClaimed.toFixed(4)),
      status: 'completed',
      date: dateStr,
      details: `Claimed dividend profit from ${investments.length} active plan(s)`
    });

    saveDB(db);

    res.json({ status: 'ok', claimedAmount: Number(totalClaimed.toFixed(4)), newBalance: Number(user.balance.toFixed(4)) });
  });

  // Submit Referral / Purchase Plan Deposit Request
  app.post('/api/user/deposit', (req, res) => {
    const { username, planId, txid, paymentMethod, screenshot } = req.body;
    let db = loadDB();

    const user = db.users[username?.toLowerCase()];
    if (!user) {
      res.status(404).json({ error: 'User session invalid.' });
      return;
    }

    const plan = INVESTMENT_PLANS.find(p => p.id === planId);
    if (!plan) {
      res.status(404).json({ error: 'Selected investment plan not found.' });
      return;
    }

    if (!txid || txid.trim().length < 6) {
      res.status(400).json({ error: 'Please enter a valid Transaction Hash / Payment reference.' });
      return;
    }

    const dateStr = new Date().toISOString().replace('T', ' ').substring(0, 16);
    const newTx: Transaction = {
      id: `dep_${Math.random().toString(36).substring(2, 9)}`,
      username: user.username,
      type: 'deposit',
      amount: plan.price,
      status: 'pending',
      date: dateStr,
      details: `${paymentMethod || 'USDT'} TxID: ${txid.trim()} (Requesting ${plan.name} - $${plan.price})`,
      screenshot: screenshot || undefined
    };

    db.transactions.push(newTx);
    saveDB(db);

    res.json({ status: 'ok', tx: newTx });
  });

  // Request Withdrawal (Minimum $2.00 check!)
  app.post('/api/user/withdraw', (req, res) => {
    const { username, amount, walletAddress, paymentMethod } = req.body;
    let db = loadDB();

    const uName = username?.toLowerCase();
    const user = db.users[uName];
    if (!user) {
      res.status(404).json({ error: 'User session invalid.' });
      return;
    }

    const numAmount = Number(amount);
    if (isNaN(numAmount) || numAmount < 2) {
      res.status(400).json({ error: 'Minimum withdrawal amount is $2.00.' });
      return;
    }

    if (user.balance < numAmount) {
      res.status(400).json({ error: 'Insufficient balance for this withdrawal.' });
      return;
    }

    if (!walletAddress || walletAddress.trim().length < 8) {
      res.status(400).json({ error: 'Please enter a valid receiving address / details.' });
      return;
    }

    // Deduct balance initially to lock it during pending state, or we can deduct upon approval.
    // Standard secure way: Deduct from available balance now so they don't request double output, refund if rejected!
    user.balance -= numAmount;

    const dateStr = new Date().toISOString().replace('T', ' ').substring(0, 16);
    const newTx: Transaction = {
      id: `with_${Math.random().toString(36).substring(2, 9)}`,
      username: user.username,
      type: 'withdrawal',
      amount: numAmount,
      status: 'pending',
      date: dateStr,
      details: `Method: ${paymentMethod || 'USDT (TRC20)'} | Address: ${walletAddress.trim()}`
    };

    db.transactions.push(newTx);
    saveDB(db);

    res.json({ status: 'ok', tx: newTx, newBalance: Number(user.balance.toFixed(4)) });
  });

  // Submit Review to build authenticity
  app.post('/api/user/review', (req, res) => {
    const { username, rating, comment } = req.body;
    let db = loadDB();

    const cleanUser = username?.trim().toLowerCase();
    if (!cleanUser || !comment || comment.trim().length < 5) {
      res.status(400).json({ error: 'Please provide a valid review comment.' });
      return;
    }

    const lastWith = db.transactions.find(t => t.username === cleanUser && t.type === 'withdrawal' && t.status === 'completed');

    const newReview: UserReview = {
      id: `rev_${Math.random().toString(36).substring(2, 9)}`,
      username: cleanUser,
      rating: Number(rating) || 5,
      comment: comment.trim(),
      date: new Date().toISOString().split('T')[0],
      payoutAmount: lastWith ? lastWith.amount : undefined
    };

    db.reviews.push(newReview);
    saveDB(db);

    res.json({ status: 'ok', review: newReview });
  });


  // --- ADMIN PORTAL ENDPOINTS ---

  function isValidAdmin(user: any, pass: any): boolean {
    const u = String(user || '').trim().toLowerCase();
    const p = String(pass || '').trim();
    if (u === 'admin' && p === 'admin123') return true;
    if ((u === 'rankinglord2@gmail.com' || u === 'rankinglord2' || u === 'ranking_lord') && (p === '@Darko492' || p === 'admin123')) return true;
    return false;
  }

  // Admin: Get all transactions
  app.get('/api/admin/all-data', (req, res) => {
    const { adminUser, adminPassword } = req.query;
    const db = loadDB();

    // Verify simple admin credentials
    if (!isValidAdmin(adminUser, adminPassword)) {
      res.status(401).json({ error: 'Unauthorized Access.' });
      return;
    }

    const pendingDeposits = db.transactions.filter(t => t.type === 'deposit' && t.status === 'pending');
    const pendingWithdrawals = db.transactions.filter(t => t.type === 'withdrawal' && t.status === 'pending');
    const allTransactions = db.transactions.slice(-100).reverse();
    const usersList = Object.values(db.users).map(u => ({
      username: u.username,
      email: u.email,
      balance: u.balance,
      withdrawn: u.withdrawn,
      referralCount: u.referralCount,
      referralEarnings: u.referralEarnings,
      referredBy: u.referredBy,
      createdAt: u.createdAt,
      investmentsCount: (db.investments[u.username] || []).length
    }));

    res.json({
      pendingDeposits,
      pendingWithdrawals,
      allTransactions,
      usersList,
      stats: db.stats
    });
  });

  // Admin Actions: Approve Transaction
  app.post('/api/admin/approve', (req, res) => {
    const { transactionId, adminUser, adminPassword, note } = req.body;
    let db = loadDB();

    if (!isValidAdmin(adminUser, adminPassword)) {
      res.status(401).json({ error: 'Unauthorized Access.' });
      return;
    }

    const txIndex = db.transactions.findIndex(t => t.id === transactionId);
    if (txIndex === -1) {
      res.status(404).json({ error: 'Transaction not found.' });
      return;
    }

    const tx = db.transactions[txIndex];
    if (tx.status !== 'pending') {
      res.status(400).json({ error: 'Transaction already processed.' });
      return;
    }

    tx.status = 'completed';
    if (note) tx.adminNote = note;

    const user = db.users[tx.username];

    if (tx.type === 'deposit') {
      // Find matching plan from metadata inside details
      // details string has standard format: "USDT TxID: <hash> (Requesting Plan X - $<price>)"
      let matchedPlan = INVESTMENT_PLANS.find(p => tx.details.includes(p.name));
      if (!matchedPlan) {
        // Fallback search price
        matchedPlan = INVESTMENT_PLANS.find(p => p.price === tx.amount) || INVESTMENT_PLANS[0];
      }

      // Add to user investments list
      if (!db.investments[tx.username]) {
        db.investments[tx.username] = [];
      }

      const nowISO = new Date().toISOString();
      const newActive: ActiveInvestment = {
        id: `active_${Math.random().toString(36).substring(2, 9)}`,
        username: tx.username,
        planId: matchedPlan.id,
        planName: `${matchedPlan.name} ($${matchedPlan.price})`,
        amount: matchedPlan.price,
        dailyProfitPercent: matchedPlan.dailyProfitPercent,
        createdAt: nowISO,
        lastClaimedAt: nowISO,
        totalEarned: 0
      };

      db.investments[tx.username].push(newActive);

      // Distribute 3% Referral Benefit to referrer if exists
      if (user && user.referredBy) {
        const referrerUsername = user.referredBy;
        const referrer = db.users[referrerUsername];
        if (referrer) {
          const promoBonus = matchedPlan.price * 0.03;
          referrer.balance += promoBonus;
          referrer.referralEarnings += promoBonus;

          // Add a referral transaction log
          const claimDate = new Date().toISOString().replace('T', ' ').substring(0, 16);
          db.transactions.push({
            id: `ref_${Math.random().toString(36).substring(2, 9)}`,
            username: referrerUsername,
            type: 'referral',
            amount: Number(promoBonus.toFixed(4)),
            status: 'completed',
            date: claimDate,
            details: `3% Referral bonus from ${tx.username}'s active investment of ${matchedPlan.name}`
          });
          log(`Awarded 3% referral reward ($${promoBonus}) to ${referrerUsername} from ${tx.username}`);
        }
      }

      // Update statistics
      db.stats.totalDeposited += matchedPlan.price;

    } else if (tx.type === 'withdrawal') {
      // Amount is already subtracted during payout request to avoid double claim.
      // Simply credit the totals withdrawn count for user and platform stats.
      if (user) {
        user.withdrawn += tx.amount;
      }
      db.stats.totalWithdrawn += tx.amount;
    }

    saveDB(db);
    res.json({ status: 'ok', message: `Successfully completed transaction ${transactionId}` });
  });

  // Admin Actions: Reject Transaction
  app.post('/api/admin/reject', (req, res) => {
    const { transactionId, adminUser, adminPassword, note } = req.body;
    let db = loadDB();

    if (!isValidAdmin(adminUser, adminPassword)) {
      res.status(401).json({ error: 'Unauthorized.' });
      return;
    }

    const txIndex = db.transactions.findIndex(t => t.id === transactionId);
    if (txIndex === -1) {
      res.status(404).json({ error: 'Transaction not found.' });
      return;
    }

    const tx = db.transactions[txIndex];
    if (tx.status !== 'pending') {
      res.status(400).json({ error: 'Transaction already processed.' });
      return;
    }

    tx.status = 'rejected';
    tx.adminNote = note || 'Rejected by administrator';

    const user = db.users[tx.username];

    // Refund withdrawal if rejected
    if (tx.type === 'withdrawal' && user) {
      user.balance += tx.amount;
    }

    saveDB(db);
    res.json({ status: 'ok', message: `Successfully rejected transaction ${transactionId}` });
  });

  // Admin Actions: Update simulated Stats
  app.post('/api/admin/update-stats', (req, res) => {
    const { adminUser, adminPassword, totalInvestors, totalDeposited, totalWithdrawn, runningDays } = req.body;
    let db = loadDB();

    if (!isValidAdmin(adminUser, adminPassword)) {
      res.status(401).json({ error: 'Unauthorized.' });
      return;
    }

    if (totalInvestors !== undefined) db.stats.totalInvestors = Number(totalInvestors);
    if (totalDeposited !== undefined) db.stats.totalDeposited = Number(totalDeposited);
    if (totalWithdrawn !== undefined) db.stats.totalWithdrawn = Number(totalWithdrawn);
    if (runningDays !== undefined) db.stats.runningDays = Number(runningDays);

    saveDB(db);
    res.json({ status: 'ok', stats: db.stats });
  });

  // Express fallback for Vite
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
});
