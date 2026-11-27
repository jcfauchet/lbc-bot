import { ISearchRepository } from '@/domain/repositories/ISearchRepository'
import { IListingRepository } from '@/domain/repositories/IListingRepository'
import { IListingImageRepository } from '@/domain/repositories/IListingImageRepository'
import { IListingSource, DataDomeBlockedError } from '@/domain/services/IListingSource'
import { Listing } from '@/domain/entities/Listing'
import { ListingImage } from '@/domain/entities/ListingImage'
import { Money } from '@/domain/value-objects/Money'
import { ListingStatus } from '@/domain/value-objects/ListingStatus'
import { Search } from '@/domain/entities/Search'
import { ScrapedListing } from '@/infrastructure/scraping/types'
import type { IPipelineTrackingRepository, ScrapeOutcome } from '@/domain/repositories/IPipelineTrackingRepository'

/**
 * The searches one run visits: the most overdue first, where a search's wait
 * since its last scrape counts `priority` times. A priority-2 search therefore
 * comes round twice as often as a priority-1 one, for the same number of
 * requests per run. Never-scraped searches go first.
 */
export function pickDueSearches(searches: Search[], max: number, now: Date = new Date()): Search[] {
  const overdue = (search: Search): number =>
    search.lastScrapedAt
      ? (now.getTime() - search.lastScrapedAt.getTime()) * (search.priority ?? 1)
      : Number.POSITIVE_INFINITY
  return searches
    .map((search, index) => ({ search, index, overdue: overdue(search) }))
    .sort((a, b) => (a.overdue === b.overdue ? a.index - b.index : b.overdue - a.overdue))
    .slice(0, max)
    .map(({ search }) => search)
}

export class RunListingScrapingUseCase {
  constructor(
    private searchRepository: ISearchRepository,
    private listingRepository: IListingRepository,
    private imageRepository: IListingImageRepository,
    private listingSourceApi: IListingSource,
    private listingSourceScraper: IListingSource,
    // How many searches one run may attempt. See SCRAPE_MAX_SEARCHES_PER_RUN:
    // DataDome refuses the tenth request of a session, so a run that tries all
    // thirteen spends its last three searches being blocked.
    private maxSearchesPerRun: number = 6,
    // Wall-clock budget for one run, checked before starting each search.
    // The route allows 800s. A fully DataDome-throttled search costs at most
    // ~145s now that the HTTP calls are bounded (three attempts, each capped
    // at two 15s requests, plus the 5s and 11s backoffs), so starting one at
    // 599s still lands under the ceiling with room to write the response.
    // Without this the function was just killed: a 504, and the search it died
    // on never got its lastScrapedAt stamped.
    private maxRunMillis: number = 600_000,
    // Optional: one row per search attempt, to measure DataDome blocking by hour
    // and search. Best-effort, a failed write never fails the run.
    private trackingRepository?: IPipelineTrackingRepository,
  ) {}

  private async getListings(search: Search): Promise<ScrapedListing[]> {
    try {
      const scrapedListingsByApi = await this.listingSourceApi.search(search.url, search.name)
      return scrapedListingsByApi
    } catch (error) {
      console.error(`Error getting listings for search: ${search.name}`, error)

      if (error instanceof DataDomeBlockedError) {
        // The browser fallback hits the same refusal, and costs a chromium
        // launch plus a screenshot upload to discover it. Measured on the 04:00
        // run of 23 Aug 2026: ~60s and one wasted Cloudinary upload per search.
        console.log('--> Refused by DataDome; not retrying through the browser')
        throw error
      }

      console.log('--> Trying to scrape with scraper...')
      const scrapedListingsByScraper = await this.listingSourceScraper.search(search.url, search.name)
      return scrapedListingsByScraper
    }
  }

  async execute(): Promise<{
    totalSearches: number
    searchesScraped: number
    searchesDeferred: number
    newListings: number
    updatedListings: number
  }> {
    const activeSearches = await this.searchRepository.findActive()
    // The most overdue searches, weighted by priority; the rest come first next run.
    const searches = pickDueSearches(activeSearches, this.maxSearchesPerRun)
    const startedAt = Date.now()

    let newListings = 0
    let updatedListings = 0
    let searchesScraped = 0

    for (const search of searches) {
      const elapsed = Date.now() - startedAt
      if (elapsed > this.maxRunMillis) {
        // Leaving the rest for the next run costs nothing: whatever is skipped
        // here is the most overdue next time.
        console.log(
          `Run budget spent after ${Math.round(elapsed / 1000)}s — ` +
            `${searches.length - searchesScraped} search(es) deferred to the next run`
        )
        break
      }

      const searchStartedAt = Date.now()
      let outcome: ScrapeOutcome = 'ok'
      let searchNewListings = 0
      try {
        console.log(`Scraping search: ${search.name}`)
        const scrapedListings = await this.getListings(search)

        // The same ad can be returned twice on a page; a batch insert would
        // trip the lbcId unique constraint and lose the whole page.
        const uniqueScraped = [
          ...new Map(scrapedListings.map((s) => [s.lbcId, s])).values(),
        ]

        // One lookup for the page instead of one per ad. This loop used to be
        // the bulk of the cron's wall time: ~35 sequential round trips per
        // search, and the run was being killed before its last search.
        const knownLbcIds = await this.listingRepository.findExistingLbcIds(
          uniqueScraped.map((s) => s.lbcId)
        )
        const fresh = uniqueScraped.filter((s) => !knownLbcIds.has(s.lbcId))
        updatedListings += uniqueScraped.length - fresh.length

        const saved = await this.listingRepository.saveMany(
          fresh.map((scraped) =>
            Listing.create({
              lbcId: scraped.lbcId,
              searchId: search.id,
              url: scraped.url,
              title: scraped.title,
              description: scraped.description,
              price: Money.fromCents(scraped.priceCents),
              city: scraped.city,
              region: scraped.region,
              publishedAt: scraped.publishedAt,
              status: ListingStatus.NEW,
            })
          )
        )

        const imageUrlsByLbcId = new Map(
          fresh.map((scraped) => [scraped.lbcId, scraped.imageUrls])
        )
        await this.imageRepository.saveMany(
          saved.flatMap((listing) =>
            (imageUrlsByLbcId.get(listing.lbcId) ?? []).map((urlRemote, position) =>
              ListingImage.create({ listingId: listing.id, urlRemote, position })
            )
          )
        )

        newListings += saved.length
        searchNewListings = saved.length
        console.log(
          `${search.name}: ${saved.length} new, ${uniqueScraped.length - fresh.length} already known`
        )

        const randomDelay = Math.floor(Math.random() * 8000) + 5000
        console.log(`Waiting ${randomDelay}ms before next search to avoid DataDome blocking...`)
        await this.delay(randomDelay)
      } catch (error) {
        console.error(`Error scraping ${search.name}:`, error)
        outcome = error instanceof DataDomeBlockedError ? 'blocked' : 'error'
        const randomDelay = Math.floor(Math.random() * 10000) + 8000
        console.log(`⚠️ Error occurred, waiting ${randomDelay}ms before next search...`)
        await this.delay(randomDelay)
      } finally {
        searchesScraped++
        await this.searchRepository.markScraped(search.id)
        await this.trackingRepository?.recordScrapeAttempt({
          searchId: search.id,
          outcome,
          newListings: searchNewListings,
          durationMs: Date.now() - searchStartedAt,
        }).catch((err) => console.error(`Scrape attempt tracking failed for ${search.name}:`, err))
      }
    }

    return {
      totalSearches: activeSearches.length,
      searchesScraped,
      searchesDeferred: activeSearches.length - searchesScraped,
      newListings,
      updatedListings,
    }
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
}

