import type { AgentRecord, PersistenceClient } from './persistence';
import { redactSecrets } from './secret-redactor';
import {
  TEAM_INBOX_ATTACH_CHARS,
  TEAM_INBOX_ATTACH_MAX,
  TEAM_INBOX_NOTE,
  TEAM_MAIL_CONTENT_MAX,
  TEAM_MAIL_PAIR_MAX,
  TEAM_MAIL_UNREAD_MAX,
  type TeamMessageKind,
} from './team-mail';
import type { TeamMail } from './team-mail-store';
import { alsoWhenToolResultDelivered } from './tool-result-delivery';

/** 受け手の AI の会社へ送ってよいか。送れない時は添えない（未読のまま残る）。 */
export type TeamInboxEgress = (
  recipient: AgentRecord,
  sender: AgentRecord,
  content: string,
) => boolean;

type Outgoing = Readonly<{
  source: AgentRecord;
  target: AgentRecord;
  content: string;
  kind: TeamMessageKind;
  replyToId?: string | undefined;
  now: Date;
}>;

const PAIR_WINDOW_MS = 60 * 60_000;

/** 連絡の上限と、道具の返事に添えて届ける所。 */
export class TeamInbox {
  egress: TeamInboxEgress | null = null;
  private readonly announced = new Set<string>();

  constructor(private readonly persistence: PersistenceClient) {}

  /** 送る前に確かめる。上への普通の報告は、上限で失わせない。 */
  assertSendable(input: Outgoing): void {
    const { source, target, content, kind, replyToId, now } = input;
    const mail = this.persistence.teamMail;
    const upward =
      (target.kind === 'leader' || source.parentAgentId === target.id) && kind === 'note';
    // Manager も kind は worker なので、親子は担当どうしに数えない。
    const peers =
      source.kind === 'worker' &&
      target.kind === 'worker' &&
      source.parentAgentId !== target.id &&
      target.parentAgentId !== source.id;
    if ((peers || kind !== 'note') && Array.from(content).length > TEAM_MAIL_CONTENT_MAX)
      throw new Error(
        `連絡は${String(TEAM_MAIL_CONTENT_MAX)}字までです。長い内容はファイルに書き、場所を伝えてください。`,
      );
    if (replyToId !== undefined) {
      const replied = mail.get(replyToId);
      if (
        replied === null ||
        replied.sourceAgentId !== target.id ||
        replied.targetAgentId !== source.id
      )
        throw new Error('replyToは、この相手から自分に届いた連絡のmessageIdを指定してください。');
    }
    if (kind === 'question' && mail.hasOpenQuestion(source.id, target.id))
      throw new Error(
        'この相手への質問は返事待ちです。重ねて聞かず、待たずに進められる作業を続けてください。',
      );
    if (
      peers &&
      mail.countBetween(
        source.id,
        target.id,
        new Date(now.getTime() - PAIR_WINDOW_MS).toISOString(),
      ) >= TEAM_MAIL_PAIR_MAX
    )
      throw new Error('この相手とのやり取りが多くなりました。Leaderに相談してください。');
    if (!upward && mail.unread(target.id).length >= TEAM_MAIL_UNREAD_MAX)
      throw new Error('相手の未読が多いため、今は送れません。');
  }

  /**
   * 待ちを早く終える未読の質問があるか。質問ごとに 1 回だけ。待ちの間に何度も呼ぶので、送信の確認は
   * ここではせず、添える時にする。
   */
  hasQuestion(taskId: string, agentId: string | undefined): boolean {
    const reader = this.reader(taskId, agentId);
    if (reader === null) return false;
    const fresh = this.persistence.teamMail
      .unread(reader.id)
      .filter(({ id, kind }) => kind === 'question' && !this.announced.has(id));
    for (const { id } of fresh) this.announced.add(id);
    return fresh.length > 0;
  }

  /** 道具の返事に、自分宛ての未読を少しだけ添える。返事が渡った時に既読にする。 */
  attach(taskId: string, agentId: string | undefined, result: unknown): void {
    if (typeof result !== 'object' || result === null || !('ok' in result) || result.ok !== true)
      return;
    const reader = this.reader(taskId, agentId);
    if (reader === null) return;
    const mail = this.readable(taskId, reader, this.persistence.teamMail.unread(reader.id));
    if (mail.length === 0) return;
    // 本文は切らずに、まとめて大きくなる時は次の返事に回す。1 件目は長くても添える。
    let chars = 0;
    const shown = mail.slice(0, TEAM_INBOX_ATTACH_MAX).filter(({ content }, index) => {
      chars += content.length;
      return index === 0 || chars <= TEAM_INBOX_ATTACH_CHARS;
    });
    Object.assign(result, {
      inbox: shown.map((message) => ({
        messageId: message.id,
        from: message.sourceAgentId,
        kind: message.kind,
        ...(message.replyToId === null ? {} : { replyTo: message.replyToId }),
        content: message.content,
      })),
      inboxNote: TEAM_INBOX_NOTE,
      ...(mail.length > shown.length ? { inboxMore: mail.length - shown.length } : {}),
    });
    this.readWhenDelivered(result, shown);
  }

  /** `team_read_messages` の結果。種類のある連絡は、添える時と同じ確認を通す。 */
  screen<T extends Readonly<{ id: string; content: string }>>(
    taskId: string,
    agentId: string,
    messages: readonly T[],
  ): {
    messages: (T & Partial<Pick<TeamMail, 'kind' | 'replyToId'>>)[];
    read(result: object): void;
  } {
    const reader = this.reader(taskId, agentId);
    const shown: TeamMail[] = [];
    const screened = messages.flatMap((message) => {
      const mail = this.persistence.teamMail.get(message.id);
      if (mail === null) return [message];
      const [ok] = reader === null ? [] : this.readable(taskId, reader, [mail]);
      if (ok === undefined) return [];
      shown.push(ok);
      return [{ ...message, content: ok.content, kind: ok.kind, replyToId: ok.replyToId }];
    });
    return { messages: screened, read: (result) => this.readWhenDelivered(result, shown) };
  }

  private readWhenDelivered(result: object, shown: readonly TeamMail[]): void {
    if (shown.length === 0) return;
    alsoWhenToolResultDelivered(result, () =>
      this.persistence.teamMail.markRead(
        shown.map(({ id }) => id),
        new Date().toISOString(),
      ),
    );
  }

  private reader(taskId: string, agentId: string | undefined): AgentRecord | null {
    const team = this.persistence.getTeamByTask(taskId);
    if (team === null) return null;
    return (
      this.persistence
        .getTeamSnapshot(team.id)
        .agents.find(({ id }) => id === (agentId ?? team.leaderAgentId)) ?? null
    );
  }

  /** 今の設定と送信の確認を通る物だけを、秘密を伏せて返す。 */
  private readable(taskId: string, reader: AgentRecord, mail: readonly TeamMail[]): TeamMail[] {
    const team = this.persistence.getTeamByTask(taskId);
    if (team === null || mail.length === 0) return [];
    const agents = this.persistence.getTeamSnapshot(team.id).agents;
    return mail.flatMap((message) => {
      const sender = agents.find(({ id }) => id === message.sourceAgentId);
      if (sender === undefined) return [];
      // 送った後に担当どうしの連絡を禁じたら、残っている物も届けない。
      if (
        sender.kind === 'worker' &&
        reader.kind === 'worker' &&
        !team.policy.allowWorkerDirectMessages
      )
        return [];
      const content = redactSecrets(message.content);
      try {
        if (this.egress !== null && !this.egress(reader, sender, content)) return [];
      } catch {
        return [];
      }
      return [{ ...message, content }];
    });
  }
}
