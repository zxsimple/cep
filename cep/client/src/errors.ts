/**
 * CEP 客户端的错误类型（client/src/errors.ts）。
 *
 * 这里只放三类错误，它们对应调用方三种完全不同的处置方式：
 *
 *     CepApiError        服务端按契约返回了错误（HTTP 非 2xx 且错误体可解析）。
 *                        调用方应读 code 决定弹选择框、补场景、退避重试还是报故障。
 *     CepTransportError  请求根本没走完（网络失败、超时、连接中断）。
 *                        它不代表服务端的业务判断，调用方通常只需退避重试。
 *     CepContractError   请求或响应不符合契约（请求体里被塞了身份字段、
 *                        2xx 响应体不是合法 JSON）。
 *                        这是代码缺陷，重试无意义，应改调用处或修服务端。
 *
 * 为什么把「按错误码分流」固化在客户端：
 *     SCENE_AMBIGUOUS（409）与 SCENE_UNRESOLVED（422）都是「不可继续」，但处置人
 *     不同——前者是命中多个并列场景，要业务人员在候选场景里选一个（客户端应弹
 *     选择框，候选列表在 details 里）；后者是零命中，要业务人员补一个场景。
 *     SPEC_VERSION_INVALID（500）同样不可继续，但它要配置者去改 Spec（客户端应报
 *     故障工单，而不是让业务人员重试）。这三个判断一旦散落在调用方，就会出现
 *     「同一个码在两处处置不同」的漂移。因此把它们做成 CepApiError 的判别属性：
 *     码表只有一份，就在本文件里，服务端新增错误码时也只需改这里。
 *
 * 约定：注释与错误信息使用中文（全角标点），标识符使用英文；本仓库禁止反引号。
 */

/** 命中多个并列场景：客户端应弹选择框，候选列表在 details 中。 */
const CODE_SCENE_AMBIGUOUS = 'SCENE_AMBIGUOUS';

/** 零命中：客户端应要求用户显式指定场景。 */
const CODE_SCENE_UNRESOLVED = 'SCENE_UNRESOLVED';

/** 配置故障：客户端不该重试，应报故障工单给配置者。 */
const CODE_SPEC_VERSION_INVALID = 'SPEC_VERSION_INVALID';

/**
 * 处置动作：调用方拿到错误后该做什么。
 *
 * 覆盖 PRD 7.4 全部十二个码，而不是只挑几个做判别。原因：只覆盖场景解析那三个码
 * 时，其余九个码的两个判别都返回 false，调用方会把「该重新认证」与「该找权限管理员」
 * 一视同仁地当成未知错误——分流等于没做。
 */
export type CepErrorAction =
  /** 身份无效，重新认证后重发。 */
  | 'reauthenticate'
  /** 权限不足，联系权限管理员开通能力域。 */
  | 'request_permission'
  /** 场景需要澄清：渲染候选列表让用户选。 */
  | 'clarify_scene'
  /** 配置故障，报工单给配置者；重试与换场景都无用。 */
  | 'fix_config'
  /** 关键事实缺失，补齐来源后可重试。 */
  | 'supply_source'
  /** 口径冲突，等业务裁决。 */
  | 'await_ruling'
  /** 上游暂时不可用，按退避重试。 */
  | 'retry_later'
  /** 预算不足，需调整范围或预算。 */
  | 'adjust_budget'
  /** Runtime 契约不兼容，需版本修复。 */
  | 'fix_runtime'
  /** 上流内容被污染，需处理来源。 */
  | 'sanitize_source'
  /** 无法归类的错误。 */
  | 'unknown';

/** 错误码到处置动作的映射。键取自 PRD 7.4 前十个码与场景解析追加的两个码。 */
const ACTION_BY_CODE: ReadonlyMap<string, CepErrorAction> = new Map<string, CepErrorAction>([
  ['AUTH_INVALID', 'reauthenticate'],
  ['PERMISSION_DENIED', 'request_permission'],
  [CODE_SCENE_AMBIGUOUS, 'clarify_scene'],
  [CODE_SCENE_UNRESOLVED, 'clarify_scene'],
  [CODE_SPEC_VERSION_INVALID, 'fix_config'],
  ['CRITICAL_CONTEXT_MISSING', 'supply_source'],
  ['METRIC_DEFINITION_CONFLICT', 'await_ruling'],
  ['PROVIDER_TIMEOUT', 'retry_later'],
  ['PROVIDER_UNAVAILABLE', 'retry_later'],
  ['BUDGET_EXCEEDED', 'adjust_budget'],
  ['RUNTIME_CONTRACT_MISMATCH', 'fix_runtime'],
  ['UPSTREAM_CONTENT_TAINTED', 'sanitize_source'],
]);

/** 需要业务人员介入的处置动作：都是「问一句就能推进」的情形。 */
const USER_ACTIONABLE: ReadonlySet<CepErrorAction> = new Set<CepErrorAction>([
  'reauthenticate',
  'request_permission',
  'clarify_scene',
  'await_ruling',
]);

/** 属于配置或部署方责任的处置动作。 */
const CONFIG_FAULT_ACTIONS: ReadonlySet<CepErrorAction> = new Set<CepErrorAction>([
  'fix_config',
  'fix_runtime',
]);

/**
 * CepApiError 的构造入参。
 *
 * 用具名对象而不是位置参数：错误体字段有六个，位置参数在调用处读不出含义，
 * 而且以后服务端加字段时不必改所有调用点。
 */
export interface CepApiErrorInit {
  /** HTTP 状态码。 */
  status: number;
  /** 服务端错误码，例如 SCENE_AMBIGUOUS；无法归类的响应见 UNPARSEABLE_ERROR。 */
  code: string;
  /** 面向使用者的中文说明。 */
  message: string;
  /** 服务端声明的可重试位；缺省按不可重试处理（宁可让上层显式判断）。 */
  retryable?: boolean;
  /** 服务端声明的「是否允许继续分析」位；缺省按 Fail Closed。 */
  allowContinue?: boolean;
  /** 服务端返回的结构化补充信息，例如候选场景列表、字段名、provider 名。 */
  details?: Record<string, unknown>;
  /** 请求追踪标识：优先取响应体 error.request_id，回退到响应头 X-Request-Id。 */
  requestId?: string;
}

/**
 * 服务端按契约返回的业务错误。
 *
 * 字段与 cep.api.schemas.ErrorBody 一一对应（D2 契约：code 与两个布尔位是客户端
 * 分流的全部依据）。客户端只「照搬」服务端的判断，不在本地重新推导：
 * 同一份错误在网关与客户端必须给出同一个处置建议。
 */
export class CepApiError extends Error {
  /** 服务端错误码，例如 SCENE_AMBIGUOUS；未分类故障为 INTERNAL_ERROR 或 UNPARSEABLE_ERROR。 */
  readonly code: string;

  /** 是否可在不改变外部条件的前提下重试。 */
  readonly retryable: boolean;

  /** 是否允许继续分析；false 表示必须 Fail Closed（不能出结论）。 */
  readonly allowContinue: boolean;

  /** 结构化补充信息；SCENE_AMBIGUOUS 时其下携带候选场景列表。 */
  readonly details: Record<string, unknown>;

  /** 请求追踪标识；请求与服务端都没带时为 undefined。 */
  readonly requestId?: string;

  /** HTTP 状态码。 */
  readonly status: number;

  constructor(init: CepApiErrorInit) {
    const message =
      init.message.trim() === ''
        ? '服务端返回错误 ' + init.code + '（HTTP ' + init.status + '），未附带说明'
        : init.message;
    super(message);
    this.name = 'CepApiError';
    this.code = init.code;
    this.retryable = init.retryable === true;
    this.allowContinue = init.allowContinue === true;
    this.details = init.details ?? {};
    this.status = init.status;
    if (init.requestId !== undefined && init.requestId !== '') {
      this.requestId = init.requestId;
    }
  }

  /**
   * 建议的处置动作，覆盖 PRD 7.4 全部十二个码。
   *
   * 客户端据它决定下一步：弹选择框、引导重新认证、报配置工单、退避重试，
   * 还是直接放弃。未登记的码返回 unknown，调用方应按「不认识的错误」保守处理。
   */
  get suggestedAction(): CepErrorAction {
    return ACTION_BY_CODE.get(this.code) ?? 'unknown';
  }

  /**
   * 是否需要业务人员介入。
   *
   * 涵盖四种情形：重新认证、申请权限、澄清场景、等待业务口径裁决。
   * 它们的共同点是「问一句就能推进」，不需要研发改代码。
   */
  get needsUserAction(): boolean {
    return USER_ACTIONABLE.has(this.suggestedAction);
  }

  /**
   * 是否是配置故障。
   *
   * 为 true 时同样不可继续，但处置人不是业务人员而是配置者：客户端应带上
   * requestId 报故障工单，并提示「Spec 版本无效，请配置方修正」。重试与
   * 让用户重新选择场景都不会让它恢复。
   */
  get isConfigFault(): boolean {
    return CONFIG_FAULT_ACTIONS.has(this.suggestedAction);
  }
}

/** CepTransportError 的构造入参。 */
export interface CepTransportErrorInit {
  /** 原始异常（网络错误、超时异常、中止异常等），用于上层排查与日志。 */
  cause?: unknown;
}

/**
 * 请求在传输层失败：网络不可达、连接被重置、超时被中断、读取响应体中断。
 *
 * 与 CepApiError 的边界：只要服务端给出了可解析的 HTTP 响应，就属于 CepApiError；
 * 这个类型只表示「请求没走完」。因此它不带 code／status 之类的业务语义字段——
 * 凭空的 code 会诱导调用方按码分流，而那些码在服务端并不存在。
 */
export class CepTransportError extends Error {
  /** 原始异常；保留它才能在日志里看到真正的失败原因（例如 ENOTFOUND）。 */
  override readonly cause?: unknown;

  constructor(message: string, init?: CepTransportErrorInit) {
    super(message, init);
    this.name = 'CepTransportError';
    if (init !== undefined) {
      this.cause = init.cause;
    }
  }
}

/** CepContractError 的构造入参。 */
export interface CepContractErrorInit {
  /** 原始异常（例如 JSON 解析异常），用于定位具体的契约破坏点。 */
  cause?: unknown;
}

/**
 * 请求或响应不符合契约。
 *
 * 两类来源：
 *     1. 调用方把身份字段塞进了请求体（服务端本来会 422，客户端提前拦下，
 *        让错误直接定位到调用处而不是网络层）；
 *     2. 服务端返回 2xx，但响应体不是合法 JSON 或为空（服务端实现漂移）。
 *
 * 注意它不是「业务错误」：出现它说明代码与契约不一致，重试、退避都没有意义。
 */
export class CepContractError extends Error {
  /** 原始异常；保留它才能看到契约破坏的具体位置。 */
  override readonly cause?: unknown;

  constructor(message: string, init?: CepContractErrorInit) {
    super(message, init);
    this.name = 'CepContractError';
    if (init !== undefined) {
      this.cause = init.cause;
    }
  }
}
