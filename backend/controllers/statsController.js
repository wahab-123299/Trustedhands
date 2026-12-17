
const User = require('../models/User');
const Job = require('../models/Job');
const ArtisanProfile = require('../models/ArtisanProfile');

// ==========================================
// PUBLIC HOMEPAGE STATISTICS
// ==========================================
exports.getHomepageStats = async (req, res, next) => {
  try {
    // Only include active artisan accounts.
    const activeArtisanIds = await User.distinct('_id', {
      role: 'artisan',
      isActive: true
    });

    const [
      registeredCustomers,
      verifiedProfessionals,
      completedJobs,
      ratingStats
    ] = await Promise.all([
      User.countDocuments({
        role: 'customer',
        isActive: true
      }),

      ArtisanProfile.countDocuments({
        userId: { $in: activeArtisanIds },
        'idVerification.isVerified': true
      }),

      Job.countDocuments({
        status: 'completed'
      }),

      ArtisanProfile.aggregate([
        {
          $match: {
            userId: { $in: activeArtisanIds },
            totalReviews: { $gt: 0 },
            averageRating: { $gt: 0 }
          }
        },
        {
          $group: {
            _id: null,
            weightedRatingTotal: {
              $sum: {
                $multiply: ['$averageRating', '$totalReviews']
              }
            },
            totalReviews: {
              $sum: '$totalReviews'
            }
          }
        }
      ])
    ]);

    const totalReviews = ratingStats[0]?.totalReviews || 0;

    const averageRating = totalReviews > 0
      ? Math.round(
          (ratingStats[0].weightedRatingTotal / totalReviews) * 10
        ) / 10
      : 0;

    return res.status(200).json({
      success: true,
      data: {
        verifiedProfessionals,
        registeredCustomers,
        completedJobs,
        averageRating,
        totalReviews
      }
    });
  } catch (error) {
    next(error);
  }
};
