export const QUESTION_RULE =
  'Never open a question dialog. Use crewmill send lead with DECISION: or BLOCKED: and your question.';
export const CHECK_RULE =
  "Do not repeat status checks of a run or a pull request in a loop, and do not use `gh run watch`: the factory sends the result. A single read of an issue, a comment, a review, a run's status or a job log is always fine. Asking for checks with the documented command, once per review round, is part of the work and not polling.";
