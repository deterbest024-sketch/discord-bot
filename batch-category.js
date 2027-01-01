const TOPICS = [
  ['horror', /\b(horror|scary|haunted)\b/i],
  ['tycoon', /\btycoon\b/i],
  ['simulator', /\bsimulator\b/i],
  ['obby', /\b(obby|obbies|parkour|obbying)\b/i],
  ['survival', /\b(survival|survive)\b/i],
  ['racing', /\b(racing|race|racer)\b/i],
  ['roleplay', /\b(roleplay|role.play|rp)\b/i],
  ['pets', /\b(pet|pets|hatch|hatching)\b/i],
  ['building', /\b(building|builder|build|factory)\b/i],
  ['adventure', /\b(adventure|exploration)\b/i]
];

function batchCategory(game) {
  const text = [game.name, game.genre, game.genre_l1, game.genre_l2].filter(Boolean).join(' ');
  const topic = TOPICS.find(([, pattern]) => pattern.test(text))?.[0] || 'other';
  const score = Number.isFinite(game.score) ? game.score : 0;
  const potential = score >= 85 ? 'high' : score >= 70 ? 'medium' : 'low';
  return { topic, potential, key: topic + ':' + potential };
}

module.exports = { batchCategory };
