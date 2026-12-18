import { AttributeValue, ConditionalCheckFailedException, DynamoDBClient, GetItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb'
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb'
import { Logger } from '@nestjs/common'
import { TaskArgs, TaskEntity, TaskNotFoundError, TaskRepository, TaskResult, TaskSource, TaskStatus } from '@titvo/trigger'

export interface TaskRepositoryOptions {
  tableName: string
  awsStage: string
  awsEndpoint: string
}

export class DynamoTaskRepository extends TaskRepository {
  private readonly logger = new Logger(DynamoTaskRepository.name)
  private readonly tableName: string
  private readonly dynamoDBClient: DynamoDBClient

  constructor (dynamoDBClient: DynamoDBClient, tableName: string) {
    super()
    this.dynamoDBClient = dynamoDBClient
    this.tableName = tableName
  }

  async save (document: TaskEntity): Promise<void> {
    const { id, jobId, status, updatedAt } = document
    if (id === undefined || jobId === undefined || status !== TaskStatus.FAILED) {
      throw new Error('Only failed tasks with a scan ID and job ID can be reconciled')
    }

    let item: Record<string, AttributeValue> | undefined
    try {
      const result = await this.dynamoDBClient.send(new UpdateItemCommand({
        TableName: this.tableName,
        Key: marshall({ scan_id: id }),
        ConditionExpression: 'attribute_exists(scan_id) AND job_id = :jobId AND #status IN (:pending, :inProgress)',
        UpdateExpression: 'SET #status = :failed, updated_at = :updatedAt',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: marshall({
          ':jobId': jobId,
          ':pending': TaskStatus.PENDING,
          ':inProgress': TaskStatus.IN_PROGRESS,
          ':failed': status,
          ':updatedAt': updatedAt
        }),
        ReturnValues: 'ALL_NEW'
      }))
      item = result.Attributes
      if (item === undefined) throw new Error('Reconciled task attributes were not returned')
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error
      item = await this.readItem(id, true)
      if (item === undefined) throw new TaskNotFoundError('Task not found')
    }

    // The pinned status use case returns these fields from the same object after save.
    const current = this.toTask(unmarshall(item))
    document.status = current.status
    document.updatedAt = current.updatedAt
    document.result = current.result
  }

  async getById (scanId: string): Promise<TaskEntity | null> {
    const item = await this.readItem(scanId)
    if (item === undefined) return null
    const unmarshalledItem = unmarshall(item)
    this.logger.debug(`Scan result: ${JSON.stringify(unmarshalledItem.scan_result)}`)
    return this.toTask(unmarshalledItem)
  }

  private async readItem (scanId: string, consistent = false): Promise<Record<string, AttributeValue> | undefined> {
    const result = await this.dynamoDBClient.send(new GetItemCommand({
      TableName: this.tableName,
      Key: marshall({ scan_id: scanId }),
      ...(consistent ? { ConsistentRead: true } : {})
    }))
    return result.Item
  }

  private toTask (unmarshalledItem: ReturnType<typeof unmarshall>): TaskEntity {
    return {
      id: unmarshalledItem.scan_id,
      source: unmarshalledItem.source as TaskSource,
      repositoryId: unmarshalledItem.repository_id,
      jobId: unmarshalledItem.job_id,
      args: unmarshalledItem.args as unknown as TaskArgs,
      result: unmarshalledItem.scan_result as unknown as TaskResult,
      status: unmarshalledItem.status as TaskStatus,
      createdAt: unmarshalledItem.created_at,
      updatedAt: unmarshalledItem.updated_at
    }
  }
}

export function createTaskRepository (options: TaskRepositoryOptions): TaskRepository {
  const dynamoDBClient = options.awsStage === 'localstack' ? new DynamoDBClient({ endpoint: options.awsEndpoint }) : new DynamoDBClient()
  return new DynamoTaskRepository(dynamoDBClient, options.tableName)
}
