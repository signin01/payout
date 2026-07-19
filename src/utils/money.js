// All internal math happens in integer paise. Rupees are only used at the
// API boundary (request/response bodies) so callers never deal with floats.

function rupeesToPaise(rupees) {
  return Math.round(rupees * 100);
}

function paiseToRupees(paise) {
  return Math.round(paise) / 100;
}

module.exports = { rupeesToPaise, paiseToRupees };
