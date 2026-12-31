// The rehearsal's own eleven players, only in its database: a graduate's progress and the starter decks' cards
const w = db.progression.find({ welcome: 'graduate' }).toArray()[0];
const src = db.collections.find().toArray().sort((a, b) => JSON.stringify(b).length - JSON.stringify(a).length)[0];
const cards = {}; db.drive_cards.find({ edition: /^ST/ }).forEach((d) => { cards['cards.' + d._id + '.plain'] = 4; });
for (let i = 0; i < 11; i++) {
  const h = '6b50000000000000000000' + String(i + 1).padStart(2, '0'), id = ObjectId(h), name = 'ensayo' + (i + 1);
  db.users.replaceOne({ _id: id }, { _id: id, username: name, email: name + '@example.invalid', password: 'x', tokenVersion: 0, verified: true, role: db.users.findOne().role }, { upsert: true });
  for (const c of ['matches', 'ranks', 'progression', 'missions', 'activity_log', 'offline_games']) db[c].deleteMany({ $or: [{ _id: id }, { _id: h }, { userId: h }, { playerIds: h }] });
  const mine = EJSON.parse(EJSON.stringify(src)); mine._id = typeof src._id === 'string' ? h : id; if (mine.userId) mine.userId = h;
  db.collections.replaceOne({ _id: mine._id }, mine, { upsert: true }); db.collections.updateOne({ _id: mine._id }, { $set: cards });
  db.progression.updateOne({ _id: id }, { $set: { welcome: w.welcome, visited: w.visited } }, { upsert: true });
}
