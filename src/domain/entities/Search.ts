export interface SearchProps {
  id: string
  name: string
  url: string
  isActive: boolean
  /** Scrape weight: priority 2 is visited twice as often as priority 1. */
  priority?: number
  /** When this search was last scraped; null when never scraped. */
  lastScrapedAt?: Date | null
  createdAt: Date
  updatedAt: Date
}

export class Search {
  private constructor(private props: SearchProps) {}

  static create(props: Omit<SearchProps, 'id' | 'createdAt' | 'updatedAt'>): Search {
    return new Search({
      ...props,
      id: '',
      createdAt: new Date(),
      updatedAt: new Date(),
    })
  }

  static fromPersistence(props: SearchProps): Search {
    return new Search(props)
  }

  get id(): string {
    return this.props.id
  }

  get name(): string {
    return this.props.name
  }

  get url(): string {
    return this.props.url
  }

  get isActive(): boolean {
    return this.props.isActive
  }

  get priority(): number {
    return this.props.priority ?? 1
  }

  get createdAt(): Date {
    return this.props.createdAt
  }

  get updatedAt(): Date {
    return this.props.updatedAt
  }

  get lastScrapedAt(): Date | null {
    return this.props.lastScrapedAt ?? null
  }

  activate(): void {
    this.props.isActive = true
    this.props.updatedAt = new Date()
  }

  deactivate(): void {
    this.props.isActive = false
    this.props.updatedAt = new Date()
  }
}

