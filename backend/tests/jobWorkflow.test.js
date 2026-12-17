const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

jest.mock('../services/notificationService', () => ({
  send: jest.fn().mockResolvedValue(undefined)
}));

jest.mock('../services/escrowService', () => ({
  releaseEscrow: jest.fn()
}));

const User = require('../models/User');
const Job = require('../models/Job');
const Application = require('../models/Application');
const Favorite = require('../models/Favorite');
const jobController = require('../controllers/jobController');

const TEST_DATABASE = 'trustedhand_job_workflow_test';
const models = [User, Job, Application, Favorite];

let replicaSet;

jest.setTimeout(120000);

beforeAll(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      storageEngine: 'wiredTiger'
    }
  });

  const uri = replicaSet.getUri(TEST_DATABASE);
  const parsedUri = new URL(uri);
  const databaseName = parsedUri.pathname.replace(/^\/+/, '');

  if (
    !['127.0.0.1', 'localhost'].includes(parsedUri.hostname) ||
    databaseName !== TEST_DATABASE
  ) {
    throw new Error('Refusing to connect to a non-test MongoDB database');
  }

  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 15000
  });

  await Promise.all(models.map(model => model.init()));
});

afterAll(async () => {
  await mongoose.disconnect().catch(() => {});

  if (replicaSet) {
    await replicaSet.stop().catch(() => {});
  }
}, 120000);

beforeEach(async () => {
  await Promise.all(models.map(model => model.deleteMany({})));
});

function mockResponse() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    }
  };

  return res;
}

async function createScenario() {
  const [customer, artisan, anotherArtisan] = await User.create([
    {
      email: 'customer.workflow@example.com',
      password: 'TestPassword123!',
      role: 'customer',
      fullName: 'Workflow Test Customer',
      phone: '08020000001',
      location: { state: 'Lagos', city: 'Ikeja' }
    },
    {
      email: 'artisan.workflow@example.com',
      password: 'TestPassword123!',
      role: 'artisan',
      fullName: 'Workflow Test Artisan',
      phone: '08020000002',
      location: { state: 'Lagos', city: 'Ikeja' }
    },
    {
      email: 'artisan2.workflow@example.com',
      password: 'TestPassword123!',
      role: 'artisan',
      fullName: 'Second Workflow Artisan',
      phone: '08020000003',
      location: { state: 'Lagos', city: 'Ikeja' }
    }
  ]);

  const job = await Job.create({
    customerId: customer._id,
    title: 'Workflow test job',
    description: 'Testing the TrustedHand job workflow',
    category: 'Home Repairs',
    location: { state: 'Lagos', city: 'Ikeja' },
    budget: 10000,
    scheduledDate: new Date(Date.now() + 24 * 60 * 60 * 1000),
    status: 'pending',
    paymentStatus: 'pending'
  });

  const [application, competingApplication] = await Application.create([
    {
      jobId: job._id,
      artisanId: artisan._id,
      coverLetter: 'I can complete this job.'
    },
    {
      jobId: job._id,
      artisanId: anotherArtisan._id,
      coverLetter: 'I am also available.'
    }
  ]);

  return {
    customer,
    artisan,
    anotherArtisan,
    job,
    application,
    competingApplication
  };
}

describe('TrustedHand job workflow', () => {
  test('accepting an application assigns the artisan and uses accepted status', async () => {
    const scenario = await createScenario();
    const res = mockResponse();

    await jobController.acceptApplication(
      {
        params: { applicationId: scenario.application._id.toString() },
        user: { _id: scenario.customer._id }
      },
      res
    );

    const updatedJob = await Job.findById(scenario.job._id);
    const acceptedApplication = await Application.findById(
      scenario.application._id
    );
    const rejectedApplication = await Application.findById(
      scenario.competingApplication._id
    );

    expect(res.statusCode).toBe(200);
    expect(updatedJob.status).toBe('accepted');
    expect(updatedJob.artisanId.toString()).toBe(
      scenario.artisan._id.toString()
    );
    expect(acceptedApplication.status).toBe('accepted');
    expect(rejectedApplication.status).toBe('rejected');
  });

  test('an artisan cannot start a job before payment is funded', async () => {
    const scenario = await createScenario();

    scenario.job.artisanId = scenario.artisan._id;
    scenario.job.status = 'accepted';
    scenario.job.paymentStatus = 'pending';
    await scenario.job.save();

    const res = mockResponse();

    await jobController.startJob(
      {
        params: { id: scenario.job._id.toString() },
        user: { _id: scenario.artisan._id }
      },
      res
    );

    const updatedJob = await Job.findById(scenario.job._id);

    expect(res.statusCode).toBe(400);
    expect(updatedJob.status).toBe('accepted');
  });

  test('an assigned artisan can start a funded accepted job', async () => {
    const scenario = await createScenario();

    scenario.job.artisanId = scenario.artisan._id;
    scenario.job.status = 'accepted';
    scenario.job.paymentStatus = 'paid';
    await scenario.job.save();

    const res = mockResponse();

    await jobController.startJob(
      {
        params: { id: scenario.job._id.toString() },
        user: { _id: scenario.artisan._id }
      },
      res
    );

    const updatedJob = await Job.findById(scenario.job._id);

    expect(res.statusCode).toBe(200);
    expect(updatedJob.status).toBe('in_progress');
    expect(updatedJob.startedAt).toBeTruthy();
  });

  test('both parties must confirm before a job becomes completed', async () => {
    const scenario = await createScenario();

    scenario.job.artisanId = scenario.artisan._id;
    scenario.job.status = 'in_progress';
    scenario.job.paymentStatus = 'paid';
    await scenario.job.save();

    const artisanRes = mockResponse();

    await jobController.completeJob(
      {
        params: { id: scenario.job._id.toString() },
        user: { _id: scenario.artisan._id }
      },
      artisanRes
    );

    let updatedJob = await Job.findById(scenario.job._id);

    expect(artisanRes.statusCode).toBe(200);
    expect(updatedJob.artisanConfirmed).toBe(true);
    expect(updatedJob.customerConfirmed).toBe(false);
    expect(updatedJob.status).toBe('in_progress');

    const customerRes = mockResponse();

    await jobController.completeJob(
      {
        params: { id: scenario.job._id.toString() },
        user: { _id: scenario.customer._id }
      },
      customerRes
    );

    updatedJob = await Job.findById(scenario.job._id);

    expect(customerRes.statusCode).toBe(200);
    expect(updatedJob.artisanConfirmed).toBe(true);
    expect(updatedJob.customerConfirmed).toBe(true);
    expect(updatedJob.status).toBe('completed');
    expect(updatedJob.completedAt).toBeTruthy();
  });

  test('hireCount increments exactly once after both parties confirm', async () => {
    const scenario = await createScenario();

    scenario.job.artisanId = scenario.artisan._id;
    scenario.job.status = 'in_progress';
    scenario.job.paymentStatus = 'paid';
    await scenario.job.save();

    // First confirmation must not count as a completed hire.
    const artisanRes = mockResponse();

    await jobController.completeJob(
      {
        params: { id: scenario.job._id.toString() },
        user: { _id: scenario.artisan._id }
      },
      artisanRes
    );

    expect(artisanRes.statusCode).toBe(200);

    let favorite = await Favorite.findOne({
      customerId: scenario.customer._id,
      artisanId: scenario.artisan._id
    });

    expect(favorite).toBeNull();

    // Second confirmation completes the job.
    const customerRes = mockResponse();

    await jobController.completeJob(
      {
        params: { id: scenario.job._id.toString() },
        user: { _id: scenario.customer._id }
      },
      customerRes
    );

    expect(customerRes.statusCode).toBe(200);

    favorite = await Favorite.findOne({
      customerId: scenario.customer._id,
      artisanId: scenario.artisan._id
    });
    

    expect(favorite).not.toBeNull();
    expect(favorite.hiredBefore).toBe(true);
    expect(favorite.hireCount).toBe(1);

    // A repeated confirmation must not increment the hire count.
    const duplicateRes = mockResponse();

    await jobController.completeJob(
      {
        params: { id: scenario.job._id.toString() },
        user: { _id: scenario.customer._id }
      },
      duplicateRes
    );

    expect(duplicateRes.statusCode).toBe(400);

    favorite = await Favorite.findOne({
      customerId: scenario.customer._id,
      artisanId: scenario.artisan._id
    });

    expect(favorite.hireCount).toBe(1);
  });

  test('simultaneous customer and artisan confirmations complete the job only once', async () => {
    const scenario = await createScenario();

    scenario.job.artisanId = scenario.artisan._id;
    scenario.job.status = 'in_progress';
    scenario.job.paymentStatus = 'paid';
    await scenario.job.save();

    const artisanRes = mockResponse();
    const customerRes = mockResponse();

    await Promise.all([
      jobController.completeJob(
        {
          params: { id: scenario.job._id.toString() },
          user: { _id: scenario.artisan._id }
        },
        artisanRes
      ),
      jobController.completeJob(
        {
          params: { id: scenario.job._id.toString() },
          user: { _id: scenario.customer._id }
        },
        customerRes
      )
    ]);

    const updatedJob = await Job.findById(scenario.job._id);

    expect(artisanRes.statusCode).toBe(200);
    expect(customerRes.statusCode).toBe(200);
    expect(updatedJob.artisanConfirmed).toBe(true);
    expect(updatedJob.customerConfirmed).toBe(true);
    expect(updatedJob.status).toBe('completed');
    expect(updatedJob.completedAt).toBeTruthy();

    const favorite = await Favorite.findOne({
      customerId: scenario.customer._id,
      artisanId: scenario.artisan._id
    });

    expect(favorite).not.toBeNull();
    expect(favorite.hiredBefore).toBe(true);
    expect(favorite.hireCount).toBe(1);
  });
  test('generic status update cannot bypass completion confirmations', async () => {
    const scenario = await createScenario();

    scenario.job.artisanId = scenario.artisan._id;
    scenario.job.status = 'in_progress';
    scenario.job.paymentStatus = 'paid';
    await scenario.job.save();

    const res = mockResponse();

    await jobController.updateJobStatus(
      {
        params: { id: scenario.job._id.toString() },
        body: { status: 'completed' },
        user: { _id: scenario.customer._id }
      },
      res
    );

    const updatedJob = await Job.findById(scenario.job._id);

    expect(res.statusCode).toBe(400);
    expect(updatedJob.status).toBe('in_progress');
    expect(updatedJob.customerConfirmed).toBe(false);
    expect(updatedJob.artisanConfirmed).toBe(false);
  });
    test('legacy accept endpoint is disabled', async () => {
    const req = {
      params: { id: new mongoose.Types.ObjectId().toString() },
      user: { _id: new mongoose.Types.ObjectId() }
    };

    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis()
    };

    await jobController.acceptJob(req, res);

    expect(res.status).toHaveBeenCalledWith(410);
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      error: {
        code: 'LEGACY_ENDPOINT_DISABLED',
        message: 'This endpoint is no longer supported. Use the application acceptance and job start workflow.'
      }
    });
  });
});