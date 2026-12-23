/**
 * Rotating fallback when DynamoDB Nurse-DailyDoses has no row for a date.
 * Matches legacy logic: ((dayOfYear - 1) % 30) + 1 → slot 1–30 (see former getDailyDose in notificationScheduler).
 */
const { DateTime } = require('luxon');

const SLOTS = [
  {
    title: 'Focus & Recall',
    message:
      'Affirmation: I am absorbing and retaining everything I study.\n\n' +
      "Prayer: God, help me recall what I've learned when I need it most.\n\n" +
      'Quote: “Every question you practice brings you closer to passing NCLEX.”',
  },
  {
    title: 'Pharmacology Progress',
    message:
      'Affirmation: I am mastering pharmacology one drug at a time.\n\n' +
      'Prayer: Lord, give me clarity as I study medications and their effects.\n\n' +
      'Quote: “You didn\'t come this far to only come this far.”',
  },
  {
    title: 'Understanding Concepts',
    message:
      'Affirmation: I understand complex concepts with ease.\n\n' +
      'Prayer: God, help me break down difficult material into manageable pieces.\n\n' +
      'Quote: “Practice questions today = confidence on test day.”',
  },
  {
    title: 'Exam Confidence',
    message:
      'Affirmation: I am prepared for my exams.\n\n' +
      'Prayer: Lord, calm my test anxiety and sharpen my focus.\n\n' +
      'Quote: “You know more than you think you do. Trust your preparation.”',
  },
  {
    title: 'Discipline',
    message:
      'Affirmation: I am disciplined in my study habits.\n\n' +
      'Prayer: God, give me the motivation to study even when I\'m tired.\n\n' +
      'Quote: “Consistency beats cramming every single time.”',
  },
  {
    title: 'Retention',
    message:
      'Affirmation: I am retaining critical information.\n\n' +
      'Prayer: Lord, help my mind hold onto what matters most.\n\n' +
      'Quote: “Every practice question is building your nursing brain.”',
  },
  {
    title: 'Pathophysiology',
    message:
      'Affirmation: I am understanding pathophysiology deeply.\n\n' +
      'Prayer: God, help me connect the dots between disease processes.\n\n' +
      'Quote: “You\'re not just memorizing. You\'re becoming a nurse.”',
  },
  {
    title: 'Test-Taking Confidence',
    message:
      'Affirmation: I am confident in my test-taking abilities.\n\n' +
      'Prayer: Lord, guide me to choose the right answers.\n\n' +
      'Quote: “Select all that apply? You got this!”',
  },
  {
    title: 'Learning from Mistakes',
    message:
      'Affirmation: I am learning from every mistake I make.\n\n' +
      'Prayer: God, help me see errors as opportunities to grow.\n\n' +
      'Quote: “Wrong answers teach you more than right ones.”',
  },
  {
    title: 'Balance',
    message:
      'Affirmation: I am balancing school, life, and self-care.\n\n' +
      'Prayer: Lord, help me prioritize what matters most each day.\n\n' +
      'Quote: “Taking breaks isn\'t lazy. It\'s strategic.”',
  },
  {
    title: 'Clinical Judgment',
    message:
      'Affirmation: I am understanding nursing priorities and interventions.\n\n' +
      'Prayer: God, sharpen my clinical judgment skills.\n\n' +
      'Quote: “ABCs, Maslow, and Safety First — you\'ve got the framework!”',
  },
  {
    title: 'Progress',
    message:
      'Affirmation: I am passing my classes one exam at a time.\n\n' +
      'Prayer: Lord, remind me that progress isn\'t always linear.\n\n' +
      'Quote: “A passing grade is still passing. Keep moving forward.”',
  },
  {
    title: 'Critical Thinking',
    message:
      'Affirmation: I am capable of critical thinking under pressure.\n\n' +
      'Prayer: God, help me think clearly during exams.\n\n' +
      'Quote: “NCLEX-style questions are training you to save lives.”',
  },
  {
    title: 'Lab Values',
    message:
      'Affirmation: I am understanding lab values and their significance.\n\n' +
      'Prayer: Lord, help me connect labs to patient care.\n\n' +
      'Quote: “Normal ranges today = safe patients tomorrow.”',
  },
  {
    title: 'Confidence',
    message:
      'Affirmation: I am growing more confident with each practice question.\n\n' +
      'Prayer: God, replace my fear with courage and competence.\n\n' +
      'Quote: “Repetition builds confidence. Keep practicing.”',
  },
  {
    title: 'Assessments',
    message:
      'Affirmation: I am mastering nursing assessments.\n\n' +
      'Prayer: Lord, train my eyes to see what patients need.\n\n' +
      'Quote: “Head-to-toe assessments will become second nature.”',
  },
  {
    title: 'Delegation',
    message:
      'Affirmation: I am understanding delegation and prioritization.\n\n' +
      'Prayer: God, give me wisdom to make sound clinical decisions.\n\n' +
      'Quote: “You\'re learning to think like a nurse.”',
  },
  {
    title: 'Med Classes',
    message:
      'Affirmation: I am remembering medication classifications.\n\n' +
      'Prayer: Lord, help me organize this information in my mind.\n\n' +
      'Quote: “Suffixes are your friends: -pril, -lol, -dipine.”',
  },
  {
    title: 'Time Management',
    message:
      'Affirmation: I am improving my time management skills.\n\n' +
      'Prayer: God, help me use my study time wisely.\n\n' +
      'Quote: “Quality over quantity. Focused study wins.”',
  },
  {
    title: 'Cardiac Care',
    message:
      'Affirmation: I am understanding cardiac rhythms and interventions.\n\n' +
      'Prayer: Lord, help me interpret what I see on the monitor.\n\n' +
      'Quote: “EKGs are puzzles, and you\'re getting better at solving them.”',
  },
  {
    title: 'Clinical Reasoning',
    message:
      'Affirmation: I am developing strong clinical reasoning.\n\n' +
      'Prayer: God, connect my knowledge to real-world application.\n\n' +
      'Quote: “You\'re preparing to save lives.”',
  },
  {
    title: 'Fundamentals',
    message:
      'Affirmation: I am mastering nursing fundamentals.\n\n' +
      'Prayer: Lord, help me build a solid foundation.\n\n' +
      'Quote: “Basics are the building blocks of excellence.”',
  },
  {
    title: 'Electrolytes',
    message:
      'Affirmation: I am understanding electrolyte imbalances.\n\n' +
      'Prayer: God, help me remember the signs and interventions.\n\n' +
      'Quote: “You\'re learning the language of the body.”',
  },
  {
    title: 'Knowledge Growth',
    message:
      'Affirmation: I am confident in my knowledge base.\n\n' +
      'Prayer: Lord, remind me of how far I\'ve come.\n\n' +
      'Quote: “Compare yourself to who you were yesterday.”',
  },
  {
    title: 'Specialty Care',
    message:
      'Affirmation: I am absorbing maternity and pediatric concepts.\n\n' +
      'Prayer: God, help me understand unique patient needs.\n\n' +
      'Quote: “You\'re learning to care for all ages.”',
  },
  {
    title: 'Mental Health',
    message:
      'Affirmation: I am understanding mental health nursing.\n\n' +
      'Prayer: Lord, give me compassion and competence.\n\n' +
      'Quote: “Therapeutic communication is a skill.”',
  },
  {
    title: 'Clinical Readiness',
    message:
      'Affirmation: I am prepared for clinical rotations.\n\n' +
      'Prayer: God, calm my nerves and guide my hands.\n\n' +
      'Quote: “Theory meets practice.”',
  },
  {
    title: 'Infection Control',
    message:
      'Affirmation: I am retaining infection control principles.\n\n' +
      'Prayer: Lord, help me protect my patients.\n\n' +
      'Quote: “Standard precautions save lives.”',
  },
  {
    title: 'Fluids & Balance',
    message:
      'Affirmation: I am understanding fluid and electrolyte balance.\n\n' +
      'Prayer: God, help me grasp complex concepts.\n\n' +
      'Quote: “You\'re piecing it all together.”',
  },
  {
    title: 'Becoming a Nurse',
    message:
      'Affirmation: I am one step closer to becoming a nurse.\n\n' +
      'Prayer: Thank you God for sustaining me through this journey.\n\n' +
      'Quote: “Every practice question is building the nurse you\'re meant to be.”',
  },
];

/**
 * @param {string} isoDate - YYYY-MM-DD
 * @param {string} fallbackProfileImage
 * @returns {{ title: string, message: string, profileImage: string } | null}
 */
function getFallbackPayloadForScheduledDate(isoDate, fallbackProfileImage) {
  if (!isoDate || typeof isoDate !== 'string') return null;
  const m = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const dt = DateTime.fromISO(isoDate, { zone: 'utc' });
  if (!dt.isValid) return null;
  const slot = ((dt.ordinal - 1) % 30);
  const dose = SLOTS[slot];
  if (!dose) return null;
  return {
    title: dose.title,
    message: dose.message,
    profileImage: fallbackProfileImage || '',
  };
}

module.exports = { getFallbackPayloadForScheduledDate };
