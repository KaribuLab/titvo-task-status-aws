import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mock, test } from 'node:test'
import {
  ConditionalCheckFailedException, DynamoDBClient, GetItemCommand, PutItemCommand, UpdateItemCommand
} from '@aws-sdk/client-dynamodb'
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb'
import { Logger } from '@nestjs/common'
import { GetTaskStatusUseCase, TaskNotFoundError } from '@titvo/trigger'
import { DynamoTaskRepository } from '../src/infrastructure/task/task.dynamo'

const table = 'task-table'
const scanId = 'scan-1'
const apiKey = 'test-key'
const updatedAt = '2026-01-01T00:00:00.000Z'
const reconciledAt = '2026-01-02T00:00:00.000Z'
const winnerAt = '2026-01-03T00:00:00.000Z'
const oldResult = { coverage: 'unrecorded' }
const diagnostics = { coverage: 'incomplete', reason: 'scanner stopped' }
const active = {
  scan_id: scanId,
  job_id: 'job-1',
  source: 'cli',
  repository_id: 'owner:repository',
  args: { repository_url: 'example.invalid' },
  status: 'IN_PROGRESS',
  created_at: updatedAt,
  updated_at: updatedAt,
  extra: { preserved: true }
}
type Row = Omit<typeof active, 'job_id'> & { job_id?: string, scan_result?: typeof oldResult }
const failed = { status: 'FAILED', updated_at: reconciledAt }
const completed = { ...active, status: 'COMPLETED', updated_at: winnerAt, scan_result: diagnostics }
const pending = { ...active, status: 'PENDING' }
const poller = { ...pending, status: 'FAILED', updated_at: winnerAt }
const replacement = { ...pending, job_id: 'job-2', updated_at: winnerAt, scan_result: diagnostics }
const unknown = { ...active, status: 'UNKNOWN', updated_at: winnerAt }
const { job_id: jobId, ...withoutJob } = active
const notFound = 'TaskNotFoundError: task-not-found failed: Task not found'

const key = { TableName: table, Key: marshall({ scan_id: scanId }) }
const update = new UpdateItemCommand({
  ...key,
  ConditionExpression: 'attribute_exists(scan_id) AND job_id = :jobId AND #status IN (:pending, :inProgress)',
  UpdateExpression: 'SET #status = :failed, updated_at = :updatedAt',
  ExpressionAttributeNames: { '#status': 'status' },
  ExpressionAttributeValues: marshall({
    ':jobId': jobId,
    ':pending': 'PENDING',
    ':inProgress': 'IN_PROGRESS',
    ':failed': 'FAILED',
    ':updatedAt': reconciledAt
  }),
  ReturnValues: 'ALL_NEW'
})
const read = new GetItemCommand(key)
const consistentRead = new GetItemCommand({ ...key, ConsistentRead: true })
const batchRead = [read, `batch:${jobId}`]
const fallback = [...batchRead, update]
const contention = [...fallback, consistentRead]

type Command = GetItemCommand | PutItemCommand | UpdateItemCommand
type Scenario = {
  initial: Row | undefined
  // The wrapper allows the Batch race to delete the row.
  race?: { row: Row | undefined }
  batchFailed?: boolean
  denied?: boolean
  updateError?: Error
  readError?: Error
  final: Row | undefined
  calls: Array<string | Command>
  response?: Row
  error?: string
}
const awsError = new Error('Access denied')
const lookalike = new Error('Unexpected error with a conditional-looking name')
lookalike.name = 'ConditionalCheckFailedException'
const scenarios: Record<string, Scenario> = {
  'ordinary fallback still returns FAILED without a result': {
    initial: active, final: { ...active, ...failed }, calls: fallback, response: { ...active, ...failed }
  },
  'fallback on an active matching job returns the newly written diagnostics': {
    initial: { ...pending, scan_result: oldResult }, race: { row: { ...active, scan_result: diagnostics } },
    final: { ...active, ...failed, scan_result: diagnostics }, calls: fallback,
    response: { ...active, ...failed, scan_result: diagnostics }
  },
  'terminal agent winner is returned and preserved': {
    initial: { ...active, scan_result: oldResult }, race: { row: completed }, final: completed,
    calls: contention, response: completed
  },
  'another poller wins and an absent result clears the old in-memory result': {
    initial: { ...pending, scan_result: oldResult }, race: { row: poller }, final: poller,
    calls: contention, response: poller
  },
  'a replacement job is not failed based on the old job': {
    initial: { ...active, scan_result: oldResult }, race: { row: replacement }, final: replacement,
    calls: contention, response: replacement
  },
  'an unrecognized concurrent status is not failed': {
    initial: { ...active, scan_result: oldResult }, race: { row: unknown }, final: unknown,
    calls: contention, response: unknown
  },
  'a deleted item is not recreated and reports the existing not-found error': {
    initial: { ...active, scan_result: oldResult }, race: { row: undefined }, final: undefined,
    calls: contention, error: notFound
  },
  'an initially missing task still reports the same not-found error': {
    initial: undefined, final: undefined, calls: [read], error: notFound
  },
  'unrelated update errors propagate without a read or retry': {
    initial: { ...active, scan_result: oldResult }, final: { ...active, scan_result: oldResult },
    updateError: awsError, calls: fallback, error: 'Error: Access denied'
  },
  'only a DynamoDB conditional exception triggers a reread': {
    initial: { ...active, scan_result: oldResult }, final: { ...active, scan_result: oldResult },
    updateError: lookalike, calls: fallback, error: 'ConditionalCheckFailedException: Unexpected error with a conditional-looking name'
  },
  'the contention reread propagates AWS errors': {
    initial: { ...active, scan_result: oldResult }, race: { row: completed }, final: completed,
    readError: awsError, calls: contention, error: 'Error: Access denied'
  },
  'access rejection never reads the item or queries Batch': {
    initial: active, final: active, denied: true, calls: [], error: 'Error: API key rejected'
  },
  'a missing job id never queries Batch or writes': {
    initial: withoutJob, final: withoutJob, calls: [read], error: 'Error: Task has no job id'
  },
  'an active job that has not failed still returns active': {
    initial: pending, final: pending, batchFailed: false, calls: batchRead, response: pending
  },
  'a terminal task still returns its result without querying Batch': {
    initial: completed, final: completed, calls: [read], response: completed
  }
}

function trace (calls: Array<string | Command>): unknown[] {
  return calls.map(call => typeof call === 'string' ? call : {
    command: call.constructor.name, input: call.input
  })
}

async function execute (scenario: Scenario): Promise<void> {
  Logger.overrideLogger(false)
  mock.method(Date.prototype, 'toISOString', () => reconciledAt)
  let row: Row | undefined = scenario.initial
  const calls: Array<string | Command> = []
  const dynamo = {
    async send (command: Command) {
      calls.push(command)
      if (command instanceof GetItemCommand) {
        if (command.input.ConsistentRead === true && scenario.readError !== undefined) throw scenario.readError
        return { Item: row === undefined ? undefined : marshall(row) }
      }
      if (scenario.updateError !== undefined) throw scenario.updateError
      if (command instanceof PutItemCommand && command.input.Item !== undefined) {
        row = unmarshall(command.input.Item) as Row
        return {}
      }
      assert.ok(command instanceof UpdateItemCommand)
      assert.deepEqual(command.input, update.input)
      if (row === undefined || row.job_id !== jobId || !['PENDING', 'IN_PROGRESS'].includes(row.status)) {
        throw new ConditionalCheckFailedException({ message: 'Condition failed', $metadata: {} })
      }
      row = { ...row, ...failed }
      return { Attributes: marshall(row) }
    }
  }
  const authorization = {
    async execute (supplied: string) {
      assert.equal(supplied, apiKey)
      if (scenario.denied === true) throw new Error('API key rejected')
    }
  }
  const batch = {
    async getJobStatus (jobId: string) {
      calls.push(`batch:${jobId}`)
      if (scenario.race !== undefined) row = scenario.race.row
      return { status: scenario.batchFailed === false ? 'RUNNING' : 'FAILED', isFailed: scenario.batchFailed !== false }
    }
  }
  const repository = new DynamoTaskRepository(dynamo as unknown as DynamoDBClient, table)
  const useCase = new GetTaskStatusUseCase(
    repository,
    authorization as unknown as ConstructorParameters<typeof GetTaskStatusUseCase>[1],
    batch as unknown as ConstructorParameters<typeof GetTaskStatusUseCase>[2]
  )
  try {
    const output = await useCase.execute({ scanId, apiKey })
    assert.deepEqual(output, {
      status: scenario.response?.status,
      updatedAt: scenario.response?.updated_at,
      result: scenario.response?.scan_result
    })
    console.log(JSON.stringify(output))
  } catch (error) {
    if (error instanceof assert.AssertionError) throw error
    if (scenario.error === notFound) assert.ok(error instanceof TaskNotFoundError)
    if (scenario.updateError !== undefined) assert.equal(error, scenario.updateError)
    if (scenario.readError !== undefined) assert.equal(error, scenario.readError)
    console.error(String(error))
    process.exitCode = 1
  } finally {
    assert.deepEqual(row, scenario.final)
    assert.deepEqual(trace(calls), trace(scenario.calls))
  }
}

const scenario = process.argv[2]
if (scenario === undefined) {
  for (const [name, expected] of Object.entries(scenarios)) {
    test(name, () => {
      const child = spawnSync(process.execPath, ['--enable-source-maps', __filename, name], { encoding: 'utf8' })
      assert.ifError(child.error)
      assert.equal(child.signal, null)
      assert.equal(child.stderr, expected.error === undefined ? '' : `${expected.error}\n`)
      assert.equal(child.stdout, expected.response === undefined ? '' : `${JSON.stringify({
        status: expected.response.status,
        updatedAt: expected.response.updated_at,
        result: expected.response.scan_result
      })}\n`)
      assert.equal(child.status, expected.error === undefined ? 0 : 1)
    })
  }
} else {
  void execute(scenarios[scenario]).catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}
