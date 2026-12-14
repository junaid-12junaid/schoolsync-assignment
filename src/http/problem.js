'use strict';
/**
 * Errors as application/problem+json (RFC 9457): type, title, status, detail.
 * `type` ends with a short code (e.g. .../not_built) that clients can branch on.
 */

const TYPE_BASE = 'https://schoolsync.example/problems/';

class Problem extends Error {
  /**
   * @param {number} status HTTP status
   * @param {string} code short code, e.g. 'not_found', 'not_built', 'invalid_suggestion'
   * @param {string} title short, human summary of the kind of problem
   * @param {string} detail what happened and what to do about it, for a person to act on
   * @param {object} [extra] extra members, e.g. { result } for a failed approval
   */
  constructor(status, code, title, detail, extra = {}) {
    super(detail);
    this.status = status;
    this.code = code;
    this.title = title;
    this.detail = detail;
    this.extra = extra;
  }

  toJSON() {
    return { type: TYPE_BASE + this.code, title: this.title, status: this.status, detail: this.detail, ...this.extra };
  }
}

const notFound = (detail = 'Nothing was found at this address for your school group.') =>
  new Problem(404, 'not_found', 'Not found', detail);

function sendProblem(res, problem) {
  res.status(problem.status).type('application/problem+json').send(JSON.stringify(problem.toJSON()));
}

module.exports = { Problem, notFound, sendProblem, TYPE_BASE };
