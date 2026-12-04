/**
 * Routes Admin pour gestion des catégories
 */
const express = require('express');
const categoryController = require('../../controllers/common/categoryController');
const adminAuth = require('../../middlewares/admin/adminAuth');

const router = express.Router();

// Reads stay public: the mobile app lists categories through this route.
// Every write (create, update, delete) requires a real admin session; the
// back-office always sends its admin token.
router.route('/')
  .get(categoryController.getCategories)
  .post(adminAuth.protect, categoryController.createCategory);

router.route('/:id')
  .get(categoryController.getCategoryById)
  .put(adminAuth.protect, categoryController.updateCategory)
  .delete(adminAuth.protect, categoryController.deleteCategory);

module.exports = router;
