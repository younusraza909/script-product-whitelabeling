import {
    Column,
    CreateDateColumn,
    Entity,
    Index,
    PrimaryGeneratedColumn,
    UpdateDateColumn,
} from 'typeorm';

@Entity('flyer_categories')
@Index(['region'])
@Index(['name'])
@Index(['region', 'name'])
@Index(['flyer_category_id', 'region'], { unique: true })
export class FlyerCategory {
    @PrimaryGeneratedColumn() id: number;

    @Column({ type: 'varchar', name: 'flyer_category_id', length: 15 })
    flyer_category_id: string;

    @Column({ type: 'varchar' }) name: string;

    @Column({ type: 'varchar', name: 'image_url' }) image_url: string;

    @Column({ type: 'varchar', default: 'DE', length: 5 }) region: string;

    @CreateDateColumn({
        type: 'timestamptz',
        default: () => 'CURRENT_TIMESTAMP',
        precision: 3,
    })
    createdAt: Date;

    @UpdateDateColumn({
        type: 'timestamptz',
        default: () => 'CURRENT_TIMESTAMP',
        precision: 3,
    })
    updatedAt: Date;
}
