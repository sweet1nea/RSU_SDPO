'use strict';

// Remark written when a borrower re-uploads documents after SDPO returned a
// request for correction (see correction.js and timeline.js). Kept in its own
// file so the timeline helper does not need a database connection to load.
const REUPLOAD_REMARK = 'Documents re-uploaded by borrower';

module.exports = { REUPLOAD_REMARK };
