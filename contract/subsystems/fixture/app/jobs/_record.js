import { Model } from '@tylix/orm'

class JobResult extends Model {
  static table = 'job_results'
  static fillable = ['worker', 'job', 'payload', 'attempt']
}

export const record = (job, payload, attempt) =>
  JobResult.create({ worker: 'node', job, payload: JSON.stringify(payload), attempt })
