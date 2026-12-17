
const express = require('express');
const router = express.Router();

const statsController = require('../controllers/statsController');

// Public homepage statistics
router.get('/', statsController.getHomepageStats);

module.exports = router;