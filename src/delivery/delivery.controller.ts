import { Controller, Get } from '@nestjs/common';
import { SkipGuard } from '../auth/decorators/skip-guard.decorator';
import { PICKUP_STATIONS } from './pickup-stations';

@Controller('delivery')
export class DeliveryController {
  /**
   * GET /delivery/pickup-stations
   *
   * Public. The stations a buyer can choose at checkout and the fee for each,
   * exactly as the payment endpoint will charge them.
   */
  @Get('pickup-stations')
  @SkipGuard()
  pickupStations() {
    return PICKUP_STATIONS;
  }
}
